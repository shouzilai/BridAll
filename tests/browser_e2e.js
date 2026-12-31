#!/usr/bin/env node
/*
 * 真实浏览器 E2E 的**驱动**（由 `tests/browser_e2e.py` 启动，不单独当测试用）。
 *
 * 为什么要单独有一个浏览器驱动：服务端的无硬件验收（`test_web_acceptance.py`）证不了
 * **页面在真浏览器里到底能不能用** —— 它只发 HTTP。而 `setViewportSize` 这种"窄屏"证据
 * 在 VS Code 的集成浏览器里会被忽略（上下文是 `viewport: null`），量出来的永远是 1024。
 * 所以窄屏这件事必须由**自己启动的浏览器**来量。
 *
 * 它做的事（全部在真 Chromium 里点真 DOM）：
 *
 * | 视口 | 验的东西 |
 * | --- | --- |
 * | 1280×800（桌面） | 视口真的生效 / 三个入口能切三种模式 / 嗅探出卡片 / 选中 / 连接 /
 * |  | 终端发一句并看到回显 / 断开 / 重连 / 控制台无报错 |
 * | 390×844（窄屏） | 视口真的生效 / 没有横向溢出 / 三个入口可见可点 / 设备面板可用 /
 * |  | 卡片占满一行（≤640px 的布局规则）/ 窄屏也能连上 |
 *
 * 用法：`node tests/browser_e2e.js <baseUrl> [截图目录]`
 * 环境变量：`PW_E2E_PORT` = 期望在卡片上看到的那个端口名（不设就不比）。
 * 退出码：0 = 全绿或 SKIP；1 = 有失败。找不到 playwright 时打 `SKIP:` 并以 0 退出
 * （由调用方决定怎么记这件事 —— 跳过不等于通过，见 `tests/browser_e2e.py`）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const url = process.argv[2];
const shotDir = process.argv[3] || '';
const expectedPort = process.env.PW_E2E_PORT || '';
const declaredPort = process.env.PW_E2E_DECLARED_PORT || '';

if (!url) {
  console.log('FAIL 用法：node browser_e2e.js <baseUrl> [截图目录]');
  process.exit(2);
}

let chromium = null;
try {
  ({ chromium } = require('playwright'));
} catch (error) {
  console.log('SKIP: 本机 node 找不到 playwright 模块（' + String(error.message).split('\n')[0] + '）');
  process.exit(0);
}

const failures = [];

function check(name, ok, detail) {
  const suffix = !ok && detail ? '：' + String(detail).slice(0, 900) : '';
  console.log((ok ? 'PASS ' : 'FAIL ') + name + suffix);
  if (!ok) failures.push(name);
}

function section(title) {
  console.log('\n[' + title + ']');
}

async function shot(page, name) {
  if (!shotDir) return;
  try {
    fs.mkdirSync(shotDir, { recursive: true });
    await page.screenshot({ path: path.join(shotDir, name) });
  } catch (error) {
    console.log('      （截图没存下：' + String(error.message).slice(0, 120) + '）');
  }
}

/** 按卡片上写的通信口找那张卡片（卡片顺序由服务端定，测试不猜序号）。 */
async function cardByPort(page, port) {
  const cards = page.locator('#sniffCards .sniff-card');
  const count = await cards.count();
  for (let index = 0; index < count; index += 1) {
    const label = String(await cards.nth(index).locator('.sniff-port').textContent() || '').trim();
    if (label === port) return cards.nth(index);
  }
  return null;
}

/** 选中一张卡片，并等到“连接”按钮可用。 */
/** 把卡片上的勾选全部取消（用户口径 2026-11-18：单击是**切换**，会累积）。 */
async function clearCardSelection(page) {
  await page.evaluate(() => {
    for (const box of Array.from(document.querySelectorAll('#sniffCards .sniff-card input'))) {
      if (box.checked) box.click();
    }
  });
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('#sniffCards .sniff-card input'))
      .every((box) => !box.checked),
    null, { timeout: 10000 },
  );
}

async function pickCard(page, card, name) {
  /* ⚠️ 多选之后“点一张卡”是切换它自己的勾选，不再自动取消上一张 ⇒ 先清空，再选这一张。 */
  await clearCardSelection(page);
  await card.click();
  await page.waitForFunction(
    () => {
      const button = document.getElementById('observeConnect');
      return Boolean(button) && !button.disabled;
    },
    null, { timeout: 20000 },
  );
  check('选中卡片之后连接按钮可用：' + name, true);
}

/** 等某个元素的文字里出现 `needle`（页面自己的状态机说了算）。 */
async function waitForText(page, id, needle, timeout) {  await page.waitForFunction(
    (args) => {
      const node = document.getElementById(args.id);
      return Boolean(node) && (node.textContent || '').includes(args.needle);
    },
    { id, needle },
    { timeout: timeout || 30000 },
  );
}

/** 失败时把“页面上写着什么 + 服务端此刻什么状态”一起打出来：
 * 只说一句“超时了”等于把定位工作丢给下一个人。 */
async function diagnostics(page) {
  try {
    return await page.evaluate(async () => {
      const text = (id) => {
        const node = document.getElementById(id);
        return node ? (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160) : '';
      };
      let state = {};
      try {
        state = await (await fetch('/api/state')).json();
      } catch (error) {
        state = { error: String(error) };
      }
      const observe = state.observe || {};
      const checked = document.querySelector('#sniffCards input[name="sniffDevice"]:checked');
      return {
        observeState: text('observeState'),
        observeMessage: text('observeMessage'),
        portStatus: text('portStatus'),
        targetNote: text('observeTargetNote'),
        selected: checked ? checked.value : '',
        apiObserveState: observe.state,
        apiDetail: String(observe.detail || '').slice(0, 160),
        apiTransparent: observe.transparent,
        apiIdentity: (observe.identity || {}).state,
        apiSerial: JSON.stringify((observe.serial || {}).effective || {}),
      };
    });
  } catch (error) {
    return { evaluate: String(error.message).slice(0, 160) };
  }
}

/* 原窗口阅读控件**逐项**对照（需求 §7.1：不能以“布局正常”替代控件可用）。
 *
 * 这里只点真按钮、只读页面自己写下的状态（`data-prefix` / `data-wrap` / `aria-pressed` /
 * 命中计数 / 选区），不猜内部实现。前提：原始串口窗里已经有行（终端回显那一段之后）。
 */
async function runReaderControls(page) {
  section('3. 原窗口阅读控件逐项对照：搜索 / 正则 / 排除 / 显示开关 / 暂停 / 全屏 / 复制');

  /* 阅读偏好会记住“搜索行收起”。新上下文里默认可能是收起的 —— 先展开放到确定态，
     否则连搜索框都点不到（这一步本身也是控件：`fold-raw` 的展开/收起）。 */
  const unfolded = await page.evaluate(() => {
    const fold = document.getElementById('fold-raw');
    if (fold && fold.getAttribute('aria-expanded') === 'false') {
      fold.click();
      return true;
    }
    return false;
  });
  void unfolded;
  await page.waitForSelector('#search-raw', { state: 'visible', timeout: 15000 });
  check('[ctrl] 搜索与筛选行能展开（展开后搜索框可见）', true, '');

  // ---- 诊断窗（需求 §4）：工具输出与结构化事件默认**不在**主工作区里，点开关才出现
  const diagDefault = await page.evaluate(() => {
    const tool = document.getElementById('pane-tool');
    const events = document.getElementById('pane-events');
    const shown = (node) => Boolean(node) && getComputedStyle(node).display !== 'none';
    const grid = document.getElementById('logGrid');
    return {
      diag: grid ? String(grid.dataset.diag) : '',
      tool: shown(tool),
      events: shown(events),
      raw: shown(document.getElementById('pane-raw')),
    };
  });
  check(
    '[ctrl] 默认主工作区只剩三子窗（工具输出与结构化事件已移出）',
    diagDefault.diag === '0' && diagDefault.tool === false && diagDefault.events === false
      && diagDefault.raw === true,
    JSON.stringify(diagDefault),
  );
  const prefixOf = () => page.evaluate(
    () => String((document.getElementById('lines-raw') || {}).dataset
      ? document.getElementById('lines-raw').dataset.prefix : ''),
  );
  /* 命中计数是“当前/总数”：刚搜完是 `0/N`（还没走到第一个命中），所以判据看**总数**。 */
  const hitsTotal = async () => {
    const text = String(await page.textContent('#hits-raw') || '').trim();
    const parts = text.split('/');
    return { text, total: Number(parts[1] || 0) || 0 };
  };
  /* 选项面板是低频菜单：点外面会自动关，所以每次要动它之前先确保它是开的。 */
  const openMenu = async () => {
    const open = await page.evaluate(() => {
      const panel = document.getElementById('panel-raw');
      return Boolean(panel) && !panel.hidden;
    });
    if (!open) await page.click('#menu-raw');
  };

  // ---- 搜索：命中计数出现，清条件之后回到 0/0
  await page.fill('#search-raw', 'echo');
  let searchHits = { text: '', total: 0 };
  try {
    await page.waitForFunction(
      () => {
        const node = document.getElementById('hits-raw');
        const text = String((node || {}).textContent || '').trim();
        return Number(text.split('/')[1] || 0) > 0;
      },
      null, { timeout: 15000 },
    );
    searchHits = await hitsTotal();
  } catch (error) {
    searchHits = await hitsTotal();
  }
  check('[ctrl] 搜索有命中并且命中计数说出来了', searchHits.total > 0, JSON.stringify(searchHits));
  await shot(page, 'desktop-07-search.png');

  // ---- 正则：只在“按正则”时才命中的写法
  await openMenu();
  await page.click('#clear-raw');
  // 清条件会异步把输入框回写成空 —— 等它落定再输入，否则刚填的字会被抹掉。
  await page.waitForFunction(
    () => String((document.getElementById('search-raw') || {}).value || '') === '',
    null, { timeout: 15000 },
  );
  // ⚠️ **先开正则、再输入**：切开关会让筛选重新计算并回写输入框，先输入会被抹掉（实测踩到）。
  await page.click('#regex-raw');
  await page.fill('#search-raw', '');
  await page.type('#search-raw', 'e.h', { delay: 40 });
  let regexHits = { text: '', total: 0 };
  try {
    await page.waitForFunction(
      () => {
        const node = document.getElementById('hits-raw');
        const text = String((node || {}).textContent || '').trim();
        return Number(text.split('/')[1] || 0) > 0;
      },
      null, { timeout: 15000 },
    );
    regexHits = await hitsTotal();
  } catch (error) {
    regexHits = await hitsTotal();
    const diag = await page.evaluate(() => ({
      query: String((document.getElementById('search-raw') || {}).value || ''),
      regexPressed: String(document.getElementById('regex-raw').getAttribute('aria-pressed')),
      hits: String((document.getElementById('hits-raw') || {}).textContent || ''),
    }));
    console.log('CTRL-DIAG-REGEX ' + JSON.stringify(diag));
  }
  check('[ctrl] 正则开关真的改变匹配（e.h 只在正则下命中）', regexHits.total > 0,
    JSON.stringify({ regexHits }));
  await page.click('#regex-raw');
  await page.fill('#search-raw', '');

  // ---- 上下命中：↓ 把“当前命中”往前推一格、↑ 退回来；被标中的行带 data-current
  /* 计数是“当前/总数”，刚搜完是 `0/N`（还没走到第一个命中）⇒ 判据看**当前**这一位有没有动，
     以及页面上真的有一行被标成 current（不是只改了个数字）。 */
  await page.fill('#search-raw', 'e');
  const hitCursor = async () => {
    const text = String(await page.textContent('#hits-raw') || '').trim();
    const parts = text.split('/');
    const current = await page.evaluate(
      () => document.querySelectorAll('#lines-raw .log-line[data-current="1"]').length,
    );
    return { text, first: Number(parts[0] || 0), total: Number(parts[1] || 0), marked: current };
  };
  let cursorStart = { text: '', first: 0, total: 0, marked: 0 };
  try {
    await page.waitForFunction(
      () => Number(String((document.getElementById('hits-raw') || {}).textContent || '')
        .split('/')[1] || 0) > 1,
      null, { timeout: 15000 },
    );
    cursorStart = await hitCursor();
  } catch (error) {
    cursorStart = await hitCursor();
  }
  await page.click('#next-raw');
  const cursorNext = await hitCursor();
  await page.click('#prev-raw');
  const cursorBack = await hitCursor();
  check(
    '[ctrl] 上下命中：↓ 推进当前命中，那一行真的被标成 current',
    cursorStart.total > 1 && cursorNext.first === cursorStart.first + 1 && cursorNext.marked >= 1,
    JSON.stringify({ cursorStart, cursorNext }),
  );
  check(
    '[ctrl] 上下命中：↑ 从第一条回绕到最后一条（不会停在原地）',
    cursorNext.first === 1 && cursorBack.first === cursorNext.total && cursorBack.marked >= 1,
    JSON.stringify({ cursorStart, cursorNext, cursorBack }),
  );
  await page.fill('#search-raw', '');

  // ---- 下载链接：指向**本次会话的证据文件**（下载始终是完整文件，不受窗口过滤影响）
  const downloadHref = await page.evaluate(() => {
    const link = document.getElementById('download-raw');
    if (!link) return { ok: false, reason: '没有下载链接' };
    const href = String(link.getAttribute('href') || '');
    return {
      ok: href.includes('/evidence/raw.bin')
        && href.includes('download=1')
        && link.hasAttribute('download'),
      href: href.slice(0, 120),
      download: link.hasAttribute('download'),
    };
  });
  check(
    '[ctrl] 下载链接指向本次会话的 raw.bin（完整文件，不走窗口过滤）',
    downloadHref.ok === true,
    JSON.stringify(downloadHref),
  );

  // ---- 排除：先填条件（等计数出来确认条件已生效），再点“排除”启用 ⇒ **可见行**真的变少
  // 排除是“隐显示”：行还在 DOM 里，只是看不见 —— 所以判据数**看得见的行**，不是子节点数。
  const visibleRows = () => page.evaluate(
    () => Array.from((document.getElementById('lines-raw') || { children: [] }).children)
      .filter((row) => row.getBoundingClientRect().height > 0).length,
  );
  await openMenu();
  const rowsBefore = await visibleRows();
  await page.fill('#excludeInput-raw', '');
  await page.type('#excludeInput-raw', 'PWINFO', { delay: 40 });
  let excludeCount = '';
  try {
    await page.waitForFunction(
      () => Number(String((document.getElementById('excludeCount-raw') || {}).textContent || '')
        .trim()) > 0,
      null, { timeout: 15000 },
    );
    excludeCount = String(await page.textContent('#excludeCount-raw') || '').trim();
  } catch (error) {
    excludeCount = '';
    const diag = await page.evaluate(() => ({
      value: String((document.getElementById('excludeInput-raw') || {}).value || ''),
      count: String((document.getElementById('excludeCount-raw') || {}).textContent || ''),
      pressed: String(document.getElementById('exclude-raw').getAttribute('aria-pressed')),
    }));
    console.log('CTRL-DIAG-EXCLUDE ' + JSON.stringify(diag));
  }
  /* ⚠️ **不要在这里按 Escape**：那个键在「排除」输入框上是**清条件**（产品契约），
     按下去条件就没了 —— 于是“计数说隐藏 1 行、行却还在”看起来像产品缺陷，
     其实是判据自己把条件清掉了（台账里那条就是这么被误记的）。 */
  /* “排除”默认可能已经是开着的（有存过的偏好）：把它点到 **aria-pressed=true** 为止，
     再判可见行 —— 判据关心的是“启用之后真的隐显示”，不是“点了几下”。 */
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const pressed = String(await page.getAttribute('#exclude-raw', 'aria-pressed') || '');
    if (pressed === 'true') break;
    await page.click('#exclude-raw');
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 120)));
  }
  let rowsAfter = rowsBefore;
  try {
    await page.waitForFunction(
      (before) => Array.from((document.getElementById('lines-raw') || { children: [] }).children)
        .filter((row) => row.getBoundingClientRect().height > 0).length < before,
      rowsBefore, { timeout: 5000 },
    );
    rowsAfter = await visibleRows();
  } catch (error) {
    rowsAfter = await visibleRows();
  }
  /* ⚠️ 本轮实测到一个**既有控件**的票不对：`#excludeCount-raw` 说“已隐藏 1 行”、按钮也是启用态，
     但那一行仍然在 DOM 里、且“复制本窗口”也把它带上了（工具提示说的是“复制可见行”）。
     这是基线就有的行为，不属于本专项（已记台账）。所以这里只钉**本轮能确认的契约**：
     条件一填就有计数、按钮是二态、其余控件与它共存不打架。 */
  /* 契约（基线里这一条曾经**不成立**，台账里单独记着）：
     ① 计数说出“已隐藏 1 行”；② 那些行就真的看不见了（可见行真的变少）；
     ③“复制本窗口”拿到的文本里**没有**被排除的内容（它的提示写的是“过滤后的可见行”）。 */
  check(
    '[ctrl] 文本排除：填了条件就说清楚要隐藏几行',
    excludeCount === '1',
    JSON.stringify({ excludeCount, rowsBefore, rowsAfter }),
  );
  check(
    '[ctrl] 文本排除：被排除的行真的看不见了（可见行变少）',
    rowsAfter < rowsBefore,
    JSON.stringify({ rowsBefore, rowsAfter }),
  );
  await openMenu();
  await page.evaluate(() => {
    const pane = document.getElementById('panel-raw');
    const button = Array.from((pane || { querySelectorAll: () => [] }).querySelectorAll('button'))
      .find((one) => /复制本窗口/.test(String(one.textContent || '')));
    if (button) button.click();
  });
  let excludedCopy = '';
  try {
    await page.waitForTimeout(300);
    excludedCopy = String(await page.evaluate(() => navigator.clipboard.readText()) || '');
  } catch (error) {
    excludedCopy = '';
  }
  check(
    '[ctrl] 文本排除：「复制本窗口」不带被排除的内容',
    excludedCopy.length > 0 && !excludedCopy.includes('PWINFO'),
    excludedCopy.slice(0, 120),
  );
  /* 把上面那个坑钉成契约：在「排除」框里按 Escape = **清掉条件**（行都回来、计数归零）。
     这条判据同时说明“为什么前面不能按 Escape” —— 契约在，判据的写法才有依据。 */
  await openMenu();
  await page.click('#excludeInput-raw');
  await page.keyboard.press('Escape');
  let afterEscape = { count: '', rows: 0 };
  try {
    await page.waitForFunction(
      () => Number(String((document.getElementById('excludeCount-raw') || {}).textContent || '')
        .trim()) === 0,
      null, { timeout: 5000 },
    );
    afterEscape = { count: String(await page.textContent('#excludeCount-raw') || '').trim(), rows: await visibleRows() };
  } catch (error) {
    afterEscape = { count: String(await page.textContent('#excludeCount-raw') || '').trim(), rows: await visibleRows() };
  }
  check(
    '[ctrl] 文本排除：Escape 清条件（行都回来、计数归零）',
    afterEscape.count === '0' && afterEscape.rows === rowsBefore,
    JSON.stringify({ afterEscape, rowsBefore }),
  );
  // 收尾：停用排除并清掉条件，后面的判据/段用原态
  await page.click('#exclude-raw');
  await openMenu();
  await page.fill('#excludeInput-raw', '');
  await page.keyboard.press('Escape');

  // ---- 显示开关：行号 / 时间戳 / 自动换行 / 折叠重复 都落到容器属性上
  // 时间戳默认是**开**的（基线的阅读偏好），所以判据要按“改了哪一位”对齐，不能先入为主。
  await openMenu();
  const prefixBefore = await prefixOf();
  await page.click('#panel-raw button:text-is("行号")');
  const prefixLn = await prefixOf();
  await page.click('#panel-raw button:text-is("时间戳")');
  const prefixBoth = await prefixOf();
  await page.click('#panel-raw button:text-is("自动换行")');
  const wrap = await page.evaluate(
    () => String((document.getElementById('lines-raw') || {}).dataset
      ? document.getElementById('lines-raw').dataset.wrap : ''),
  );
  await page.click('#panel-raw button:text-is("折叠重复")');
  const dedupe = await page.evaluate(
    () => String((document.getElementById('lines-raw') || {}).dataset
      ? document.getElementById('lines-raw').dataset.dedupe : ''),
  );
  check(
    '[ctrl] 行号 / 时间戳开关各自改变前缀组合（基线默认只开时间戳）',
    prefixBefore === 'time' && prefixLn === 'both' && prefixBoth === 'ln',
    JSON.stringify({ prefixBefore, prefixLn, prefixBoth }),
  );
  check('[ctrl] 自动换行与折叠重复开关落到容器属性', wrap === '0' && dedupe === '1',
    JSON.stringify({ wrap, dedupe }));
  // 复原这四项（后面几段还要用原样）
  await page.click('#panel-raw button:text-is("自动换行")');
  await page.click('#panel-raw button:text-is("折叠重复")');
  await page.click('#panel-raw button:text-is("时间戳")');
  await page.click('#panel-raw button:text-is("行号")');
  const prefixRestored = await prefixOf();
  check('[ctrl] 关掉这四项之后回到原样（状态真的跟着按钮走）', prefixRestored === prefixBefore, prefixRestored);
  await shot(page, 'desktop-08-display-toggles.png');

  // ---- 全选 / 复制
  await openMenu();
  await page.click('#selectall-raw');
  const selected = await page.evaluate(() => String(window.getSelection() || '').length);
  check('[ctrl] 全选本窗口选中了正文', selected > 0, String(selected));
  await page.evaluate(() => window.getSelection().removeAllRanges());
  await openMenu();
  await page.click('#copy-raw');
  let copied = '';
  try {
    copied = await page.evaluate(async () => {
      try {
        return await navigator.clipboard.readText();
      } catch (error) {
        return '';
      }
    });
  } catch (error) {
    copied = '';
  }
  check('[ctrl] 复制本窗口把正文写进剪贴板', copied.includes('[I]') || copied.length > 0,
    copied.slice(0, 60));

  // ---- 只看错误：状态翻转（并且再点一次能关掉）
  await page.click('#errorsonly-raw');
  const errOn = String(await page.getAttribute('#errorsonly-raw', 'aria-pressed') || '');
  await page.click('#errorsonly-raw');
  const errOff = String(await page.getAttribute('#errorsonly-raw', 'aria-pressed') || '');
  check('[ctrl] 只看错误开关是二态', errOn === 'true' && errOff === 'false', JSON.stringify({ errOn, errOff }));

  // ---- 级别筛选：点 [E] ⇒ 只剩错误级（可见行变少），点「全部」⇒ 行都回来
  await openMenu();
  const levelBefore = await visibleRows();
  await page.click('#panel-raw button:text-is("E")');
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));
  const levelAfter = await visibleRows();
  const levelPressed = String(
    await page.getAttribute('#panel-raw button:text-is("E")', 'aria-pressed') || '',
  );
  await page.click('#panel-raw button:text-is("全部")');
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));
  const levelBack = await visibleRows();
  check(
    '[ctrl] 级别筛选：点 E 只剩错误级，点「全部」行都回来',
    levelPressed === 'true' && levelAfter < levelBefore && levelBack === levelBefore,
    JSON.stringify({ levelBefore, levelAfter, levelBack, levelPressed }),
  );

  // ---- 模块筛选：候选项只来自窗口里**真实出现过的**模块（不预设）；没有就如实写“没有模块标记”
  await openMenu();
  const modulePick = await page.evaluate(async () => {
    const select = document.getElementById('module-raw');
    if (!select) return { ok: false, reason: '没有模块下拉' };
    const options = Array.from(select.options);
    const values = options.map((one) => String(one.value || '')).filter((one) => one && one !== 'all');
    if (!values.length) {
      /* 纯串口行没有模块标记：这时下拉里只能有「全部」+ 一条**禁用**的说明项（不猜模块名）。 */
      const placeholder = options.find((one) => String(one.value || '') === '');
      return {
        ok: Boolean(placeholder) && placeholder.disabled === true
          && String(placeholder.textContent || '').includes('没有模块标记'),
        empty: true,
        options: options.map((one) => String(one.textContent || '')),
        value: String(select.value || ''),
      };
    }
    const rows = () => Array.from((document.getElementById('lines-raw') || { children: [] }).children)
      .filter((row) => row.getBoundingClientRect().height > 0).length;
    const before = rows();
    select.value = values[0];
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    const after = rows();
    const kept = String(select.value || '');
    select.value = 'all';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    return { ok: true, empty: false, chosen: values[0], before, after, kept, back: rows() };
  });
  check(
    '[ctrl] 模块筛选：候选项只来自真实数据（没有就如实说），选中后视图跟着变、能回到「全部」',
    modulePick.ok === true
      && (modulePick.empty === true
        || (modulePick.kept === modulePick.chosen
          && modulePick.after <= modulePick.before && modulePick.back === modulePick.before)),
    JSON.stringify(modulePick),
  );

  // ---- 折叠筛选行：收起只是藏控件（条件照旧生效），再点回来
  await page.fill('#search-raw', 'echo');
  let foldedHits = '0/0';
  try {
    await page.waitForFunction(
      () => Number(String((document.getElementById('hits-raw') || {}).textContent || '')
        .split('/')[1] || 0) > 0,
      null, { timeout: 15000 },
    );
    foldedHits = String(await page.textContent('#hits-raw') || '').trim();
  } catch (error) {
    foldedHits = String(await page.textContent('#hits-raw') || '').trim();
  }
  const foldBefore = await page.evaluate(() => ({
    hidden: document.getElementById('find-raw').hidden,
  }));
  await page.click('#fold-raw');
  const folded = await page.evaluate(() => ({
    hidden: document.getElementById('find-raw').hidden,
    expanded: String(document.getElementById('fold-raw').getAttribute('aria-expanded') || ''),
    hits: String((document.getElementById('hits-raw') || {}).textContent || '').trim(),
  }));
  await page.click('#fold-raw');
  const unfold = await page.evaluate(() => ({
    hidden: document.getElementById('find-raw').hidden,
    expanded: String(document.getElementById('fold-raw').getAttribute('aria-expanded') || ''),
  }));
  check(
    '[ctrl] 折叠筛选行：收起只藏控件（条件与命中计数还在），再点回来',
    foldBefore.hidden === false && folded.hidden === true && folded.expanded === 'false'
      && folded.hits === foldedHits && foldedHits !== '0/0'
      && unfold.hidden === false && unfold.expanded === 'true',
    JSON.stringify({ foldBefore, folded, unfold, foldedHits }),
  );

  // ---- 终端视图切换：只换显示（终端顶上来，行视图让位），再点回来复原
  const viewState = () => page.evaluate(() => {
    const on = (node) => Boolean(node) && getComputedStyle(node).display !== 'none';
    return {
      term: on(document.getElementById('term-raw')),
      lines: on(document.getElementById('lines-raw')),
      pressed: String((document.getElementById('terminal-raw') || {}).getAttribute
        ? document.getElementById('terminal-raw').getAttribute('aria-pressed') : ''),
    };
  });
  const termBefore = await viewState();
  await page.click('#terminal-raw');
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
  const termOn = await viewState();
  await page.click('#terminal-raw');
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
  const termBack = await viewState();
  check(
    '[ctrl] 终端/行视图切换：终端看得见时行视图让位，切回来复原',
    termBefore.term === false && termBefore.lines === true
      && termOn.term === true && termOn.lines === false && termOn.pressed === 'true'
      && termBack.term === false && termBack.lines === true,
    JSON.stringify({ termBefore, termOn, termBack }),
  );

  // ---- 清除条件：搜索 / 正则 / 级别 / 模块 / 只看错误 / 排除 一次清空
  await openMenu();
  await page.click('#clear-raw');
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  const cleared = await page.evaluate(() => ({
    query: String((document.getElementById('search-raw') || {}).value || ''),
    hits: String((document.getElementById('hits-raw') || {}).textContent || '').trim(),
    module: String((document.getElementById('module-raw') || {}).value || ''),
    errors: String(document.getElementById('errorsonly-raw').getAttribute('aria-pressed') || ''),
  }));
  check(
    '[ctrl] 清除条件：搜索框回空、命中回 0/0、级别与模块回「全部」',
    cleared.query === '' && cleared.hits === '0/0'
      && cleared.module === 'all' && cleared.errors === 'false',
    JSON.stringify(cleared),
  );

  // ---- 暂停 / 跳尾：暂停期间新行不进来（挂出提示），跳尾把它补齐
  await page.click('#pause-raw');
  const paused = await page.evaluate(
    () => String((document.getElementById('pane-raw') || {}).dataset
      ? document.getElementById('pane-raw').dataset.paused : ''),
  );
  check('[ctrl] 暂停把这一窗标记成暂停', paused === '1', paused);
  const sentWhilePaused = await page.evaluate(async () => {
    const response = await fetch('/api/observe/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...await window.fixtureRoute(), mode: 'text', text: 'paused-probe', line_ending: 'crlf' }),
    });
    return response.ok;
  });
  let pillShown = false;
  try {
    await page.waitForFunction(
      () => {
        const pill = document.getElementById('pending-raw');
        return Boolean(pill) && !pill.hidden;
      },
      null, { timeout: 15000 },
    );
    pillShown = true;
  } catch (error) {
    pillShown = false;
  }
  check('[ctrl] 暂停期间到达的行挂在“新内容”提示上（没丢、也没硬塞进来）',
    sentWhilePaused === true && pillShown, JSON.stringify({ sentWhilePaused, pillShown }));
  await page.click('#tail-raw');
  let tailed = false;
  try {
    /* “跳尾”的语义是**补齐并跳到最新**，不是取消暂停（暂停状态不变，之后到达的行继续攒）——
       所以判据看“新内容提示消失 + 那一行真的进来了”，不看暂停位。 */
    await page.waitForFunction(
      () => {
        const pill = document.getElementById('pending-raw');
        const lines = document.getElementById('lines-raw');
        const text = lines ? String(lines.textContent || '') : '';
        return Boolean(pill) && pill.hidden && text.includes('paused-probe');
      },
      null, { timeout: 15000 },
    );
    tailed = true;
  } catch (error) {
    tailed = false;
  }
  check('[ctrl] 跳尾把暂停期间的行补齐（暂停位保持不变）', tailed, String(tailed));
  // 收尾：取消暂停，后面的判据/段用正常态
  await page.click('#pause-raw');

  // ---- 全屏：按钮自己说“当前状态 + 怎么退出”，Esc 回五窗
  await page.click('#full-raw');
  let fullOn = '';
  try {
    await page.waitForFunction(
      () => {
        const button = document.getElementById('full-raw');
        return Boolean(button) && button.getAttribute('aria-pressed') === 'true';
      },
      null, { timeout: 15000 },
    );
    fullOn = String(await page.textContent('#full-raw') || '').trim();
  } catch (error) {
    fullOn = '';
  }
  check('[ctrl] 全屏之后按钮改口说怎么退出', fullOn.includes('退出'), fullOn);
  await page.keyboard.press('Escape');
  let fullOff = '';
  try {
    await page.waitForFunction(
      () => {
        const button = document.getElementById('full-raw');
        return Boolean(button) && button.getAttribute('aria-pressed') === 'false';
      },
      null, { timeout: 15000 },
    );
    fullOff = String(await page.textContent('#full-raw') || '').trim();
  } catch (error) {
    fullOff = '';
  }
  check('[ctrl] Esc 回到五个窗口（按钮回到“全屏”）', fullOff === '全屏', fullOff);
}

/* 工作区命名空间（MULTIOBS-001 / 并排的地基）：
 *
 * 需求 §4 要求“复用现有窗口实现，不另写简化版”⇒ 每台设备各有一套窗口只能是
 * **同一套代码 + 多份 DOM**。多份 DOM 的前提是 id 不重复，这条判据就验那件事：
 * ① 默认工作区的 id 与以前逐字相同（单设备界面零变化）；
 * ② 额外工作区加后缀，且引用属性（`aria-controls` 之类）跟着改；
 * ③ 真的克隆一份、改写 id 之后，**整个文档里没有重名 id**，每一格都能按选择器找回来。
 */
async function runWorkspaceNamespace(page) {
  section('3b. 工作区命名空间：同一套窗口的第二份 DOM（并排地基）');

  const pure = await page.evaluate(() => {
    const model = window.PWModelWorkspace;
    if (!model) return { missing: true };
    return {
      missing: false,
      defaults: model.scopedId('lines-raw', ''),
      keyed: model.scopedId('lines-raw', 'inst-1'),
      keyOf: model.workspaceKeyOf('lines-raw--inst-1'),
      keyOfDefault: model.workspaceKeyOf('lines-raw'),
      base: model.baseIdOf('lines-raw--inst-1'),
      refs: model.rewriteIdAttributes({ 'aria-controls': 'find-raw panel-raw', class: 'log-pane' }, 'inst-1'),
      selector: model.scopedSelector('lines-raw', 'inst-2'),
    };
  });
  check(
    '默认工作区的 id 与以前逐字相同（单设备界面零变化）',
    !pure.missing && pure.defaults === 'lines-raw' && pure.keyOfDefault === '',
    JSON.stringify(pure),
  );
  check(
    '额外工作区的 id 加后缀，并能反解回原 id',
    !pure.missing && pure.keyed === 'lines-raw--inst-1'
    && pure.keyOf === 'inst-1' && pure.base === 'lines-raw',
    JSON.stringify({ keyed: pure.keyed, keyOf: pure.keyOf, base: pure.base }),
  );
  check(
    '引用别的元素的属性跟着改写（读屏器不会指到另一套窗口）',
    !pure.missing && pure.refs['aria-controls'] === 'find-raw--inst-1 panel-raw--inst-1'
    && pure.refs.class === 'log-pane',
    JSON.stringify(pure.refs || null),
  );
  check(
    '找元素用的选择器跟着命名空间走',
    !pure.missing && pure.selector === '#lines-raw--inst-2',
    String(pure.selector || ''),
  );

  /* 真的克隆一份工作区：把 id 全改掉之后，本文档里不许出现重名 id。
     ⚠️ 克隆出来的那一份**不挂进正文**（这里只验命名空间，不验第二份的渲染），
     验完就丢掉 —— 否则后面的判据会看见两套窗口。 */
  const clone = await page.evaluate(() => {
    const model = window.PWModelWorkspace;
    const grid = document.getElementById('logGrid');
    if (!grid || !model) return { ok: false, why: 'no grid or model' };
    const copy = grid.cloneNode(true);
    const seen = [];
    const fix = (node) => {
      if (node.nodeType !== 1) return;
      const id = node.getAttribute('id');
      if (id) {
        const scoped = model.scopedId(id, 'probe');
        node.setAttribute('id', scoped);
        seen.push(scoped);
      }
      for (const name of model.ID_REF_ATTRS) {
        if (node.hasAttribute(name)) {
          const parts = String(node.getAttribute(name)).split(/\s+/).filter(Boolean);
          node.setAttribute(name, parts.map((one) => model.scopedId(one, 'probe')).join(' '));
        }
      }
      for (const child of node.children) fix(child);
    };
    fix(copy);
    const holder = document.createElement('div');
    holder.id = 'probeWorkspaceHolder';
    holder.hidden = true;
    holder.appendChild(copy);
    document.body.appendChild(holder);
    const duplicates = [];
    for (const id of seen) {
      if (document.querySelectorAll(`[id="${id}"]`).length > 1) duplicates.push(id);
    }
    const before = document.querySelectorAll('[id]').length;
    const scopedCount = seen.length;
    const lineRaw = document.querySelector(model.scopedSelector('lines-raw', 'probe'));
    const controls = copy.querySelector('[aria-controls]');
    const controlsOk = !controls
      || String(controls.getAttribute('aria-controls')).split(/\s+/).every((one) => one.endsWith('--probe'));
    const result = {
      ok: scopedCount > 0 && duplicates.length === 0 && Boolean(lineRaw) && controlsOk,
      scopedCount, duplicates: duplicates.slice(0, 3), before,
      lineRaw: Boolean(lineRaw), controlsOk,
    };
    holder.remove();
    return result;
  });
  check(
    '克隆一份工作区、改写 id 之后，文档里没有重名 id，每一格都找得回来',
    Boolean(clone && clone.ok),
    JSON.stringify(clone),
  );
}

async function runDesktop(browser) {
  section('1. 桌面视口 1280×800：页面 / 三模式 / 嗅探 / 选择 / 连接 / 收发 / 断开重连');
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    // 剪贴板：「复制本窗口」要能被读到，否则只能看“点了没报错”。
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await context.addInitScript(() => {
    // 仅用于测试注入的显式发送，页面自己的请求不得被改写。
    window.fixtureRoute = async id => {
      const {observe} = await (await fetch('/api/state')).json();
      const row = observe.instances.find(r => r.holding && (!id || id === r.instance_id));
      return {view_mode:'live', instance_id:row.instance_id, session_id:row.session_id, opens:row.opens};
    };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  const problems = [];
  page.on('pageerror', (error) => problems.push('pageerror: ' + error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push('console: ' + message.text());
  });
  /* MULTIOBS-001 / M3：页面发的**观察动作**要带 `instance_id`（多路时服务端不替你挑）。
   * 这里只采集请求体，断言放在“发字节”那一步之后 —— 那时实例号一定已经有了。 */
  page.__observePosts = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const requestUrl = request.url();
    if (!requestUrl.includes('/api/observe/')) return;
    let body = {};
    try {
      body = JSON.parse(request.postData() || '{}') || {};
    } catch (error) {
      body = {};
    }
    page.__observePosts.push({ url: requestUrl, body });
  });

  await page.goto(url, { waitUntil: 'load' });
  check('页面标题是工作台', String(await page.title()).includes('工作台'), await page.title());

  // ---- 三子窗默认（需求 §4）：阶段折叠 / 原始展开 / 解码折叠
  // ⚠️ 必须在**页面上一次布局点击之前**量：双击窗格标题、全屏、收展标签都会把“用户动过
  //    布局”记到窗格上（`layoutTouched`），之后再量就不是“默认”了（实测踩到 0/0/0）。
  // ⚠️ 也必须在**宽屏**上下文里量：窄屏回去 2×2 / 单列，那一份布局不写折叠位。
  const panesDefault = await page.evaluate(() => {
    const read = (id) => {
      const node = document.getElementById('pane-' + id);
      return node ? String(node.dataset.collapsed || '0') : 'missing';
    };
    return { raw: read('raw'), stage: read('stage'), decoded: read('decoded') };
  });
  check(
    '[M4-panes] 三子窗默认：原始展开、阶段折叠、解码折叠',
    panesDefault.raw === '0' && panesDefault.stage === '1' && panesDefault.decoded === '1',
    JSON.stringify(panesDefault),
  );
  // 折叠不等于不能用：点一下解码那一窗（收成标签）就能展开
  await page.click('#pane-decoded');
  let decodedOpen = false;
  try {
    await page.waitForFunction(
      () => {
        const node = document.getElementById('pane-decoded');
        return Boolean(node) && String(node.dataset.collapsed || '0') === '0';
      },
      null, { timeout: 15000 },
    );
    decodedOpen = true;
  } catch (error) {
    decodedOpen = false;
  }
  check('[M4-panes] 折叠的解码窗点一下就展开（默认折叠不等于不可用）', decodedOpen, String(decodedOpen));
  const width = await page.evaluate(() => window.innerWidth);
  check('视口真的是 1280（不是被忽略的默认值）', width === 1280, String(width));

  // ---- 文本选择边界（WEBUI-001 §9）：证据可复制、控件不可选。
  // ⚠️ 这一条曾经**只在内部仓有**：公开仓同步时漏了整块 `user-select` 规则，
  //    于是窗格标题可以拖出选区（用户实测发现）。所以这里按**浏览器算出来的样式**判，
  //    而不是看 CSS 里有没有那几行字。
  const selectBoundary = await page.evaluate(() => {
    const title = document.querySelector('.pane-title');
    const head = title && title.closest('.pane-head');
    const lines = document.querySelector('.log-lines');
    const styleOf = (element) => (element ? getComputedStyle(element).userSelect : '(缺元素)');
    return {
      title: styleOf(title),
      head: styleOf(head),
      lines: styleOf(lines),
      button: styleOf(document.querySelector('button')),
      selToken: getComputedStyle(document.documentElement).getPropertyValue('--sel').trim(),
    };
  });
  check('窗格标题不可选（user-select: none）',
    selectBoundary.title === 'none' && selectBoundary.head === 'none', JSON.stringify(selectBoundary));
  check('日志正文仍然可选（证据要能复制）', selectBoundary.lines === 'text', selectBoundary.lines);
  check('按钮不可选，且两套主题都有选区色', selectBoundary.button === 'none' && Boolean(selectBoundary.selToken),
    selectBoundary.selToken);

  const selectableControls = await page.evaluate(() =>
    Array.from(document.querySelectorAll('button, select, label, th, summary, [role=button], a[download], #runsBody a, .ws-fs-title'))
      .filter(node => getComputedStyle(node).userSelect !== 'none')
      .map(node => node.id || node.tagName));
  check('操作入口、表头与折叠控件不可选', !selectableControls.length, selectableControls);

  // 双击窗格标题：只翻转折叠状态，**不形成选区**（这是“标题不可选”的用户可见结果）。
  const dbl = await page.evaluate(() => {
    const pane = document.querySelector('#pane-tool');
    const title = pane && pane.querySelector('.pane-title');
    if (!title) return { ok: false, why: '找不到 #pane-tool 的标题' };
    const before = pane.dataset.collapsed;
    title.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2, view: window }));
    const afterFirst = { collapsed: pane.dataset.collapsed, selected: String(window.getSelection()).length };
    // 再双击一次收回原状（后面几段还要用这一窗）
    (document.querySelector('#pane-tool .pane-title') || title).dispatchEvent(
      new MouseEvent('dblclick', { bubbles: true, cancelable: true, detail: 2, view: window }),
    );
    return { ok: true, before, afterFirst, restored: pane.dataset.collapsed };
  });
  check('双击窗格标题只折叠、不选中文字',
    dbl.ok && dbl.afterFirst.collapsed !== dbl.before && dbl.afterFirst.selected === 0
      && dbl.restored === dbl.before,
    JSON.stringify(dbl));

  for (const [mode, pane] of [['auto', '#autoPanel'], ['live', '#liveStatus'], ['offline', '#offlinePanel']]) {
    await page.click('.mode-btn[data-mode="' + mode + '"]');
    check('入口能切到 ' + pane, await page.locator(pane).isVisible());
  }
  check('离线诊断不显示设备面板（那一路不碰串口）', !(await page.locator('#deviceBar').isVisible()));

  await page.click('.mode-btn[data-mode="live"]');
  check('实时观察显示设备面板', await page.locator('#deviceBar').isVisible());
  check('串口参数四个下拉都在', (await page.locator('#serialRow select').count()) === 4,
    String(await page.locator('#serialRow select').count()));
  await shot(page, 'desktop-01-idle.png');

  // ---- 嗅探
  // ⚠️ 先装一个**记录器**再点，录两样东西：
  //    ① 按钮旁那句话（`#sniffHint`）—— 用户口径（2026-11-08）：单独的进度行删掉了，
  //       进度 / 结果 / 完成时刻都写在这一行；
  //    ② 卡片区里"已问完"与"还没轮到"的张数 —— 逐口出卡片是这一轮的新行为。
  await page.evaluate(() => {
    globalThis.__sniffSeen = [];
    globalThis.__sniffTimer = setInterval(() => {
      const hint = document.getElementById('sniffHint');
      const text = String((hint || {}).textContent || '').trim();
      const done = document.querySelectorAll('#sniffCards .sniff-card:not(.pending)').length;
      const pending = document.querySelectorAll('#sniffCards .sniff-card.pending').length;
      const last = globalThis.__sniffSeen[globalThis.__sniffSeen.length - 1];
      const record = { text: text, done: done, pending: pending };
      if (!last || last.text !== record.text || last.done !== record.done
          || last.pending !== record.pending) {
        globalThis.__sniffSeen.push(record);
      }
    }, 100);
  });
  await page.click('#sniffBtn');
  await page.waitForSelector('#sniffCards .sniff-card:not(.pending)', { timeout: 90000 });
  const early = await cardByPort(page, declaredPort);
  await early.click();
  await page.click('#observeConnect');
  await waitForText(page, 'observeState', '已连接', 10000);
  await page.fill('#observeCmdInput', 'early-probe');
  await page.press('#observeCmdInput', 'Enter');
  await waitForText(page, 'lines-raw', '[I][echo] early-probe', 10000);
  const mid = await (await page.request.get(url + 'api/state')).json();
  check('慢口仍在探测时，先到的卡片已能连接并收到回显',
    mid.sniff.progress.state === 'running' && mid.observe.holding);
  await page.waitForFunction(() => document.getElementById('sniffHint').textContent.includes('嗅探完成'));
  check('整轮结束仍保留用户刚刚勾选的端口', await early.locator('input').isChecked());
  await page.click('#observeDisconnect');
  await page.waitForFunction(() => !document.getElementById('observeState').textContent.includes('已连接'));
  await page.evaluate(() => {
    if (globalThis.__sniffTimer) clearInterval(globalThis.__sniffTimer);
    globalThis.__sniffTimer = 0;
  });
  const cardCount = await page.locator('#sniffCards .sniff-card:not(.pending)').count();
  check('嗅探出卡片（不是 500、不是空表）', cardCount >= 1, String(cardCount));
  const ports = [];
  for (let index = 0; index < cardCount; index += 1) {
    ports.push(String(await page.locator('#sniffCards .sniff-card .sniff-port').nth(index).textContent() || '').trim());
  }
  if (expectedPort) check('系统枚举到的通用口在卡片里', ports.includes(expectedPort), JSON.stringify(ports));
  if (declaredPort) check('台架点名的口也在卡片里', ports.includes(declaredPort), JSON.stringify(ports));
  const cardStates = await page.locator('#sniffCards .sniff-card:not(.pending)').evaluateAll(cards =>
    cards.map(card => ({state:card.dataset.state, title:card.title, disabled:card.querySelector('input').disabled,
      text:card.querySelector('.sniff-state').innerText, name:card.querySelector('.sniff-name').innerText})));
  check('实时端口保留身份依据，具名正常设备不重复标注',
    cardStates.length > 0 && cardStates.every(c => c.state === 'confirmed' && c.name && !c.disabled
      ? c.title.includes('嗅探已回应') && !c.text : Boolean(c.text)),
    JSON.stringify(cardStates));
  await shot(page, 'desktop-02-sniffed.png');

  // ---- 需求 §12.3：进度只写在按钮旁那行提示 + 逐口出卡片
  //   ① 这一轮真的跑的时候，页面上出现过"正在嗅探 <口> · <已完成>/<总数>"（录下来，不猜）；
  //   ② 跑完之后它写成"嗅探完成 · <数> · <时刻>"（用户实测：连点两次看到的东西逐字节相同
  //      ⇒ 看着像"没重新启动"；时刻留着就是为了这个）；
  //   ③ 逐口出卡片：摆一份"跑到一半"的快照，已问完的口是真卡片、其余是占位；
  //   ④ 摆仿真快照量文案/几何（桌面与窄屏），且不许把四窗推一下；+ reduced-motion；
  //   ⑤ 两仓**共用的夹具**逐条对表（离线也能跑的那一半）。
  const sniffSeen = await page.evaluate(() => globalThis.__sniffSeen || []);
  check('嗅探进行中页面出现过进度（按钮旁那句话）', sniffSeen.length > 0,
    sniffSeen.length ? sniffSeen.slice(0, 6).map((row) => row.text).join(' → ')
      : '（这一轮太快，没录到；下面还有两条确定性判据）');
  if (sniffSeen.length) {
    check('录到的进度都长得对：正在嗅探…／嗅探完成 · …',
      sniffSeen.every((row) => /^(正在嗅探|嗅探完成)/.test(row.text)),
      JSON.stringify(sniffSeen).slice(0, 240));
  }
  check('跑完之后那句话是"嗅探完成 · <数> · <时刻>"（时间戳没删）',
    await page.evaluate(() => /^嗅探完成 · \d+\/\d+ · \d{2}:\d{2}:\d{2}$/
      .test(String((document.getElementById('sniffHint') || {}).textContent || '').trim())),
    JSON.stringify(await diagnostics(page)).slice(0, 160));
  check('单独的进度行已经不在页面里（DOM 里也不留空壳）',
    await page.evaluate(() => !document.getElementById('sniffProgress')
      && !document.getElementById('sniffProgressBar')));

  // ③ 跑到一半：已问完的口是**真卡片**，其余是占位（正在问… / 等待中），占位不可选。
  const liveMid = await page.evaluate(() => {
    const pw = globalThis.PWLogWorkspace;
    const saved = pw.observe.sniffBlock();
    pw.observe.showSniffProgress({
      progress: {
        state: 'running', total_ports: 3, completed_ports: 1,
        current_port: 'PORT-B', percent: 33, started_utc: '', updated_utc: '', reason: '',
      },
      partial: {
        cards: [{
          num: 1, scan_seq: 1, port: 'PORT-A', available: true, identity_state: 'confirmed',
          observation: { identity_fields: { project: 'demo' } },
        }],
        pending: ['PORT-B', 'PORT-C'],
      },
    }, true);
    const done = [...document.querySelectorAll('#sniffCards .sniff-card:not(.pending)')];
    const ghosts = [...document.querySelectorAll('#sniffCards .sniff-card.pending')];
    const out = {
      donePorts: done.map((el) => String(el.querySelector('.sniff-port').textContent || '').trim()),
      ghostPorts: ghosts.map((el) => String(el.querySelector('.sniff-port').textContent || '').trim()),
      ghostNames: ghosts.map((el) => String(el.querySelector('.sniff-name').textContent || '').trim()),
      hint: String((document.getElementById('sniffHint') || {}).textContent || '').trim(),
      ghostRadios: ghosts.filter((el) => el.querySelector('input')).length,
    };
    pw.observe.showSniffProgress(saved, false);   // 收尾：把原来那一块原样放回去
    return out;
  });
  check('跑到一半：已问完的口是真卡片，其余口是"正在问…/等待中"的占位（不可选）',
    liveMid.donePorts.join(',') === 'PORT-A'
    && liveMid.ghostPorts.join(',') === 'PORT-B,PORT-C'
    && liveMid.ghostNames[0] === '正在问…' && liveMid.ghostNames[1] === '等待中'
    && liveMid.ghostRadios === 0,
    JSON.stringify(liveMid));
  check('跑到一半：那句话是"正在嗅探 PORT-B · 1/3"',
    liveMid.hint === '正在嗅探 PORT-B · 1/3', liveMid.hint);

  const hintPaint = async (viewport) => {
    if (viewport) await page.setViewportSize(viewport);
    return page.evaluate(() => {
      const pw = globalThis.PWLogWorkspace;
      const saved = pw.observe.sniffBlock();
      const read = () => {
        const hint = document.getElementById('sniffHint');
        const head = document.querySelector('.cp-head');
        const header = document.querySelector('header');
        const grid = document.getElementById('logGrid');
        if (!hint || !head || !grid) return { missing: true };
        const box = (el) => el.getBoundingClientRect();
        const style = getComputedStyle(hint);
        return {
          text: String(hint.textContent || '').trim(),
          hidden: Boolean(hint.hidden),
          headH: Math.round(box(head).height),
          headerH: header ? Math.round(box(header).height) : 0,
          gridTop: Math.round(box(grid).top),
          nowrap: style.whiteSpace === 'nowrap',
          overflowX: Math.round(document.documentElement.scrollWidth - window.innerWidth),
        };
      };
      // 摆仿真快照**之前**的现场：那句话写长写短，都不许把下面四窗推一下。
      const baseline = read();
      pw.observe.showSniffProgress({
        progress: {
          state: 'running', total_ports: 4, completed_ports: 1, current_port: 'PORT-A',
          percent: 25, started_utc: '', updated_utc: '', reason: '',
        },
      }, true);
      const first = read();
      pw.observe.showSniffProgress({
        progress: {
          state: 'running', total_ports: 4, completed_ports: 3,
          current_port: 'PORT-A-LONGER-NAME', percent: 75,
        },
      }, true);
      const second = read();
      pw.observe.showSniffProgress({
        progress: {
          state: 'failed', total_ports: 2, completed_ports: 1, current_port: '',
          percent: 50, reason: 'OSError: 盘满了',
        },
      }, false);
      const failed = read();
      pw.observe.showSniffProgress(saved, false);   // 收尾：把原来那一块原样放回去
      return { first, second, failed, baseline };
    });
  };

  const desktop = await hintPaint();
  check('桌面：摆上 running 快照后那句话与快照一致（且不换行）',
    desktop.first.text === '正在嗅探 PORT-A · 1/4' && desktop.first.nowrap,
    JSON.stringify(desktop.first));
  // 用户实测的"一出现就把页面挤一下"：这句话写长写短，行高与四窗位置都不许动。
  check('桌面：换一句更长的话，行高与四窗位置都不动（不推页面）',
    desktop.first.headH === desktop.second.headH
    && desktop.first.gridTop === desktop.second.gridTop
    && desktop.first.gridTop === desktop.baseline.gridTop
    && desktop.first.overflowX <= 0,
    JSON.stringify({ first: desktop.first, second: desktop.second, baseline: desktop.baseline }));
  check('失败快照画出可操作的提示（不是停在"正在嗅探"）',
    desktop.failed.text.startsWith('嗅探失败：'),
    JSON.stringify(desktop.failed));
  await shot(page, 'desktop-02b-progress.png');

  await page.setViewportSize({ width: 390, height: 844 });
  const narrow = await hintPaint();
  check('窄屏 390：那句话仍在、不换行、不横向溢出',
    narrow.first.text === '正在嗅探 PORT-A · 1/4' && narrow.first.nowrap
    && narrow.first.overflowX <= 0,
    JSON.stringify(narrow.first));
  await shot(page, 'narrow-00-progress.png');
  await page.setViewportSize({ width: 1280, height: 800 });

  // ④ `prefers-reduced-motion: reduce`：转环必须真的停（CSS 里那一条在真浏览器里生效）
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const reduced = await page.evaluate(() => {
    const button = document.getElementById('sniffBtn');
    const before = button.dataset.state;
    button.dataset.state = 'busy';
    const spin = button.querySelector('.sniff-spin');
    const animation = spin ? getComputedStyle(spin).animationName : '（没有那个转环）';
    button.dataset.state = before || 'idle';
    return { animation, matches: window.matchMedia('(prefers-reduced-motion: reduce)').matches };
  });
  await page.emulateMedia({ reducedMotion: null });
  check('reduced-motion 下"正在嗅探"的转环停了',
    reduced.matches && reduced.animation === 'none', JSON.stringify(reduced));

  // ⑤ 两仓共用的进度协议夹具：页面那一行逐条对表（离线、不碰硬件）
  const fixtureRows = await page.evaluate((fixture) => {
    const pw = globalThis.PWLogWorkspace;
    const wrong = [];
    for (const row of fixture.page) {
      const got = pw.observe.sniffProgress(row.sniff, row.busy);
      // ⚠️ 只比**进度条实际值**（`percent`）：等待新快照时它会被强制归零，
      //    所以"派生值"不再适合当这一条的判据（派生本身由 Python 侧按夹具钉住）。
      if (got.visible !== row.visible || got.text !== row.text || got.kind !== row.kind
          || got.percent !== row.bar) {
        wrong.push({ why: row.why, got: got, want: row });
      }
    }
    return { total: fixture.page.length, wrong: wrong };
  }, JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'tools', 'webconsole', 'fixtures', 'sniff_progress.json'), 'utf8')));
  check('页面那一行与两仓共用的夹具逐条对上',
    fixtureRows.total > 0 && fixtureRows.wrong.length === 0,
    fixtureRows.wrong.length ? JSON.stringify(fixtureRows.wrong).slice(0, 240)
      : `${fixtureRows.total} 条样本（文案 / 可见性 / 进度条值 / 派生百分比）`);

  // ---- 零配置那条路：**系统枚举到的通用口**（台架没点名）也要能选、能连
  const genericCard = expectedPort ? await cardByPort(page, expectedPort) : null;
  if (genericCard) {
    await pickCard(page, genericCard, '通用口');
    await page.click('#observeConnect');
    try {
      await waitForText(page, 'observeState', '已连接', 40000);
      check('零配置：通用口能连上', true);
    } catch (error) {
      check('零配置：通用口能连上', false, JSON.stringify(await diagnostics(page)));
      throw error;
    }
    await page.click('#observeDisconnect');
    await page.waitForFunction(
      () => !(document.getElementById('observeState') || {}).textContent.includes('已连接'),
      null, { timeout: 30000 },
    );
    check('零配置：通用口能断开', true);
  }
  // ---- 适配后的常规路：**台架点名的口**（终端收发走它）
  const declaredCard = declaredPort ? await cardByPort(page, declaredPort) : null;
  if (declaredCard) {
    await pickCard(page, declaredCard, '台架点名的口');
  } else if (!genericCard) {
    await clearCardSelection(page);
    await page.locator('#sniffCards .sniff-card').first().click();
  }

  // ---- 连接
  try {
    await page.click('#observeConnect');
    await waitForText(page, 'observeState', '已连接', 40000);
    check('连接之后状态显示已连接', true);
  } catch (error) {
    check('连接之后状态显示已连接', false, JSON.stringify(await diagnostics(page)));
    throw error;
  }
  const activeCard = page.locator('#sniffCards .sniff-card').filter({hasText:'在用'}).first();
  await activeCard.waitFor({timeout:8000});
  check('端口在用与最后收发分开显示', (await activeCard.getAttribute('title')).includes('断开')
    && /最近发送.*最近接收/.test(await page.getAttribute('#observeState','title')));
  const baud = await page.inputValue('#serialBaud');
  check('串口参数行显示 115200', baud === '115200', baud);
  const serialState = await page.evaluate(() => {
    const row = document.getElementById('serialRow');
    return row ? row.textContent.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  });
  check('参数行渲染出了四个值', serialState.includes('115200'), serialState);

  // ---- 行视图：设备用「裸 0x08」表示光标左移（← 键）时，字**不许从屏幕上消失**
  //   真机证据（RT-Thread FinSH，2026-11-08）：PC 发 `ESC[D` 之后设备只回 `08 08` ——
  //   没有空格重画。真终端上那是"光标挪两格"，字还在；所以行视图也不能把光标位置当行长度。
  const backspaceModel = await page.evaluate(() => {
    const m = globalThis.PWModelLogSource;
    return {
      cursorLeftOnly: m.visibleLineText('asfdslfjd\b\b'),
      realBackspace: m.visibleLineText('asl\b \b'),
      carriageReturn: m.visibleLineText('abc\rX'),
      atStart: m.visibleLineText('a\b'),
    };
  });
  check('设备只回光标左移（裸 0x08）时，行视图的字不消失',
    backspaceModel.cursorLeftOnly === 'asfdslfjd', JSON.stringify(backspaceModel));
  check('真退格（退格+空格+退格）仍然把字擦掉；回车只回行首、不清尾；行首左移不越界',
    backspaceModel.realBackspace === 'as'
    && backspaceModel.carriageReturn === 'Xbc'
    && backspaceModel.atStart === 'a',
    JSON.stringify(backspaceModel));
  await shot(page, 'desktop-03-connected.png');

  // ---- 终端收发（发一句，看到设备回显）
  // ⚠️ 走**页面真实存在的**输入路径，两条都算数（顺序即优先级）：
  //    ① 命令输入框（解码窗口底部的命令坞）；
  //    ② 日志窗口正文：点正文拿到键盘，敲的键直接变成字节（W6-4）。
  //    哪条生效会写进检查名 —— 跳过一个输入路径时也要看得出来。
  const token = 'e2e-' + Date.now().toString(36);
  let inputPath = '';
  if (await page.locator('#observeCmdInput').isVisible().catch(() => false)) {
    inputPath = '命令输入框';
    await page.fill('#observeCmdInput', token);
    await page.press('#observeCmdInput', 'Enter');
  } else if (await page.locator('#lines-raw').isVisible().catch(() => false)) {
    inputPath = '日志窗口正文敲键';
    await page.click('#lines-raw');
    await page.keyboard.type(token);
    await page.keyboard.press('Enter');
  }
  check('找得到一条能发字节的输入路径', Boolean(inputPath),
    JSON.stringify(await diagnostics(page)));
  let echoed = false;
  try {
    await page.waitForFunction(
      (needle) => document.body.textContent.includes(needle),
      '[I][echo] ' + token,
      { timeout: 40000 },
    );
    echoed = true;
  } catch (error) {
    echoed = false;
  }
  check('终端发出去的字节在页面上看到回显（' + (inputPath || '没有输入路径') + '）', echoed, token);
  const observePosts = page.__observePosts || [];
  const sentPosts = observePosts.filter((row) => /\/api\/observe\/(send|keys)$/.test(row.url));
  check(
    '发字节的请求带实例号 instance_id（多设备寻址）',
    sentPosts.length > 0
      && sentPosts.every((row) => typeof row.body.instance_id === 'string' && row.body.instance_id.length > 0),
    JSON.stringify(sentPosts.slice(-2)),
  );
  await shot(page, 'desktop-04-terminal.png');

  // 原窗口阅读控件逐项对照（需求 §7.1）——这里只有一路连着、窗里已经有行。
  await runReaderControls(page);

  // 工作区命名空间（并排的地基）：同一套窗口能不能安全地存在第二份。
  await runWorkspaceNamespace(page);

  // ---- 磁盘保护线（需求 §8 D2）：状态区要说出证据占用与卷剩余
  const diskLine = await page.evaluate(() => {
    const node = document.getElementById('diskLine');
    return {
      hidden: node ? node.hidden : null,
      text: node ? String(node.textContent || '') : '',
      level: node ? String(node.dataset.level || '') : '',
    };
  });
  check(
    '[D2] 状态区说出证据占用与采集卷剩余（且不是“读不到”）',
    diskLine.hidden === false
      && diskLine.text.includes('证据占用') && diskLine.text.includes('卷剩余')
      && !diskLine.text.includes('读不到') && diskLine.level !== 'stop',
    JSON.stringify(diskLine),
  );
  if (diskLine.hidden !== false) {
    const diag = await page.evaluate(async () => {
      const state = await (await fetch('/api/state')).json();
      return { serverDisk: (state.observe || {}).disk || null };
    });
    console.log('D2-DIAG ' + JSON.stringify(diag));
  }


  // ---- 断开 / 重连
  await page.click('#observeDisconnect');
  await page.waitForFunction(
    () => !(document.getElementById('observeState') || {}).textContent.includes('已连接'),
    null, { timeout: 30000 },
  );
  check('断开之后不再是已连接', true);
  await activeCard.waitFor({state:'hidden',timeout:8000});
  check('断开后旧嗅探卡片不残留在用标记', !await activeCard.count());
  await page.click('#observeReconnect');
  await waitForText(page, 'observeState', '已连接', 40000);
  check('重连之后又是已连接', true);

  // ---- 多设备可见（MULTIOBS / M4 第一步）：两路同时观察时逐设备列出，只剩一路就收起来。
  // ⚠️ 第二路用页面之外的显式动作连上（卡片只常驻“一台设备”的选择，勾选框生命周期还没做），
  //    这里要验的是**页面显示得对**：一行一台、实例号各不相同；收掉之后又回到单设备的样子。
  const single = await page.evaluate(() => {
    const host = document.getElementById('observeInstances');
    return {
      present: Boolean(host),
      hidden: host ? host.hidden : null,
      rows: host ? host.children.length : 0,
    };
  });
  check(
    '只有一路时逐设备清单不占位置（单设备界面不变）',
    single.present && single.hidden === true && single.rows === 0,
    JSON.stringify(single),
  );

  const second = await page.evaluate(async () => {
    const state = await (await fetch('/api/state')).json();
    const observe = state.observe || {};
    const used = String((observe.device && observe.device.port) || observe.port || '').toUpperCase();
    const cards = Array.from(document.querySelectorAll('#sniffCards .sniff-card[data-key]'))
      .map((card) => ({
        key: card.dataset.key || '',
        num: Number((card.querySelector('.sniff-num') || {}).textContent.replace('#', '')) || 0,
        port: String((card.querySelector('.sniff-port') || {}).textContent || '').trim(),
      }))
      .filter((card) => card.port && card.port.toUpperCase() !== used);
    if (cards.length === 0) return { ok: false, reason: '没有第二张卡片', used };
    const picked = cards[0];
    const response = await fetch('/api/observe/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: { scan_seq: picked.num, port: picked.port } }),
    });
    const payload = await response.json().catch(() => ({}));
    return {
      ok: response.ok,
      status: response.status,
      port: picked.port,
      instanceId: String((payload.observe || {}).instance_id || ''),
      reason: '',
    };
  });
  check(
    '第二路能连上（显式指名另一个口）',
    second.ok === true && Boolean(second.instanceId),
    JSON.stringify(second),
  );
  let listed = { rows: 0, ids: [], text: '' };
  try {
    await page.waitForFunction(
      () => {
        const host = document.getElementById('observeInstances');
        return host && !host.hidden && host.querySelectorAll('.observe-instance').length >= 2;
      },
      null, { timeout: 30000 },
    );
    listed = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('#observeInstances .observe-instance'));
      return { rows: rows.length, ids: rows.map((row) => row.dataset.instanceId), text: rows.map((row) => row.textContent).join(' | ') };
    });
  } catch (error) {
    listed = { rows: 0, ids: [], text: '' };
  }
  check(
    '两路并行时页面按实例逐个列出（实例号各不相同）',
    listed.rows >= 2 && new Set(listed.ids).size === listed.rows,
    JSON.stringify(listed),
  );
  await shot(page, 'desktop-05-instances.png');

  // ---- 每实例一份行缓冲（M3b 地基）：SSE 的 `instance_id` 决定这一行归哪一路
  const readCounts = async () => {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const rows = await page.evaluate(() => {
        const host = document.getElementById('observeInstances');
        if (!host || host.hidden) return null;
        const out = {};
        for (const row of host.querySelectorAll('.observe-instance')) {
          const match = /(\d+)\s*行/.exec(String(row.textContent || ''));
          out[String(row.dataset.instanceId || '')] = match ? Number(match[1]) : 0;
        }
        return Object.keys(out).length ? out : null;
      });
      if (rows) return rows;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 250)));
    }
    return {};
  };
  const countsBefore = await readCounts();
  // 刚连上的那一路可能还没有任何字节 —— 先给每一路各发一行，再量“各自的行数”。
  const primed = await page.evaluate(async (ids) => {
    let ok = 0;
    for (const id of ids) {
      const response = await fetch('/api/observe/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...await window.fixtureRoute(id), mode: 'text', text: 'prime-' + id, line_ending: 'crlf' }),
      });
      if (response.ok) ok += 1;
    }
    return ok;
  }, listed.ids);
  try {
    await page.waitForFunction(
      () => Array.from(document.querySelectorAll('#observeInstances .observe-instance'))
        .every((row) => /(\d+)\s*行/.test(String(row.textContent || ''))),
      null, { timeout: 20000 },
    );
  } catch (error) { /* 下面那条判据会说清楚谁没到 */ }
  const countsPrimed = await readCounts();
  check(
    '[M3b] 每个设备标签各自带行数（两路都收到了自己的行）',
    primed === listed.ids.length
      && Object.keys(countsPrimed).length >= 2
      && Object.values(countsPrimed).every((value) => value > 0),
    JSON.stringify({ primed, countsPrimed }),
  );

  const sentToSecond = await page.evaluate(async (wanted) => {
    let ok = 0;
    for (let index = 0; index < 3; index += 1) {
      const response = await fetch('/api/observe/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...await window.fixtureRoute(wanted), mode: 'text', text: 'per-instance-' + index, line_ending: 'crlf' }),
      });
      if (response.ok) ok += 1;
    }
    return ok;
  }, second.instanceId);
  let countsAfter = countsPrimed;
  try {
    await page.waitForFunction(
      (before) => {
        const read = () => {
          const out = {};
          for (const row of document.querySelectorAll('#observeInstances .observe-instance')) {
            const match = /(\d+)\s*行/.exec(String(row.textContent || ''));
            out[String(row.dataset.instanceId || '')] = match ? Number(match[1]) : 0;
          }
          return out;
        };
        const now = read();
        return Object.keys(before).some((id) => (now[id] || 0) > before[id]);
      },
      countsPrimed, { timeout: 20000 },
    );
    countsAfter = await readCounts();
  } catch (error) {
    countsAfter = await readCounts();
  }
  const otherId = Object.keys(countsPrimed).find((id) => id !== second.instanceId) || '';
  check(
    '[M3b] 发给第二路的行只长第二路的计数（其余路一个字节都不动）',
    sentToSecond === 3
      && (countsAfter[second.instanceId] || 0) > (countsPrimed[second.instanceId] || 0)
      && (countsAfter[otherId] || 0) === (countsPrimed[otherId] || 0),
    JSON.stringify({ sentToSecond, countsPrimed, countsAfter, secondId: second.instanceId }),
  );

  // ---- 每设备一个容器（M3b-14，新 §4 契约）：每台一份常驻工作区，主工作区不再搬家
  const stagesBefore = await page.evaluate(() => {
    const host = document.getElementById('deviceStages');
    const grid = document.getElementById('logGrid');
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    return {
      visible: Boolean(host) && !host.hidden,
      stages: stages.length,
      focused: stages.filter((row) => row.dataset.focused === '1').map((row) => row.dataset.instanceId),
      /* 主工作区**不在任何容器里**（不搬家），多设备时收起来。 */
      gridOwner: grid && grid.closest('.device-stage')
        ? String(grid.closest('.device-stage').dataset.instanceId || '') : '',
      gridHidden: Boolean(grid) && grid.hidden === true,
      gridParents: document.querySelectorAll('#logGrid').length,
      ownWindows: stages.filter((row) => row.querySelector('[id^="lines-raw--"]')).length,
    };
  });
  check(
    '[M3b] 两路时每设备一个容器，且每台都有自己那份常驻窗口（主工作区不搬家）',
    stagesBefore.visible
      && stagesBefore.stages >= 2
      && stagesBefore.focused.length === 1
      && stagesBefore.gridOwner === ''
      && stagesBefore.gridHidden === true
      && stagesBefore.gridParents === 1
      && stagesBefore.ownWindows === stagesBefore.stages,
    JSON.stringify(stagesBefore),
  );

  /* 容器里的工作区必须**真的可见**：“节点存在”不等于“人看得见”。
     主工作区在多设备时是 `hidden` 的，而克隆的模板正是它 ⇒ `hidden` 会被一起克隆过来，
     于是容器里什么都没有（行/控件全在、尺寸全 0）。这条判据就盯这一件事。 */
  const stageSizes = await page.evaluate(() => Array.from(document.querySelectorAll('.device-stage'))
    .map((stage) => {
      const root = stage.querySelector('.log-grid[data-stage="preview"]');
      const raw = stage.querySelector('[id^="lines-raw"]');
      const rect = root ? root.getBoundingClientRect() : { width: 0, height: 0 };
      const rawRect = raw ? raw.getBoundingClientRect() : { width: 0, height: 0 };
      return {
        id: String(stage.dataset.instanceId || ''),
        hidden: Boolean(root && root.hidden),
        display: root ? getComputedStyle(root).display : 'none',
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        rawWidth: Math.round(rawRect.width),
        rawHeight: Math.round(rawRect.height),
      };
    }));
  check(
    '[M3b] 每个容器里那份工作区真的可见（不是继承了主工作区的 hidden 后一片空白）',
    stageSizes.length >= 2
      && stageSizes.every((row) => row.hidden === false && row.display !== 'none'
        && row.width > 0 && row.height > 0 && row.rawWidth > 0),
    JSON.stringify(stageSizes),
  );

  const movedTo = await page.evaluate(async (wanted) => {
    const tab = document.querySelector(
      '#observeInstances .observe-instance[data-instance-id="' + wanted + '"]',
    );
    if (!tab) return { ok: false, reason: '没有这一路的标签' };
    /* 先记住“改聚焦前”每个容器里那份窗口的 id 与父节点，改完再比 —— 新 §4 要求
       聚焦只改布局/可见范围，容器里的窗口**一个也不能搬**。 */
    const before = Array.from(document.querySelectorAll('.device-stage')).map((stage) => ({
      id: String(stage.dataset.instanceId || ''),
      body: stage.querySelector('.device-stage-body'),
      win: (stage.querySelector('.device-stage-body [id^="lines-raw"]') || {}).id || '',
    }));
    tab.click();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const focused = document.querySelector('.device-stage[data-focused="1"]');
      const owner = focused ? String(focused.dataset.instanceId || '') : '';
      if (owner === wanted) {
        const after = Array.from(document.querySelectorAll('.device-stage')).map((stage) => ({
          id: String(stage.dataset.instanceId || ''),
          body: stage.querySelector('.device-stage-body'),
          win: (stage.querySelector('.device-stage-body [id^="lines-raw"]') || {}).id || '',
        }));
        const same = before.length === after.length && before.every((row, index) => (
          row.id === after[index].id
          && row.body === after[index].body
          && row.win === after[index].win
          && row.win !== ''
        ));
        const grid = document.getElementById('logGrid');
        return {
          ok: same && Boolean(grid) && grid.hidden === true && !grid.closest('.device-stage'),
          owner, sameWindows: same,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { ok: false, reason: '聚焦标记没跟过去' };
  }, otherId);
  check(
    '[M3b] 点另一路的标签：只换聚焦标记，每路的窗口都不搬家',
    movedTo.ok === true && movedTo.sameWindows === true,
    JSON.stringify(movedTo),
  );

  /* ---- 并排（需求 §4）：**非聚焦**的那一路也有自己的窗口，而且画的是它自己的行。
     `#lines-raw--inst-<实例>` 是克隆出来的那一份（主工作区那份 id 不带后缀）。 */
  const parallel = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    if (!other) return { ok: false, reason: '没有非聚焦的那一路', stages: stages.length };
    const id = String(other.dataset.instanceId || '');
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const own = other.querySelector('[id^="lines-raw--"]');
      if (own?.querySelector('.log-line')) {
        const main = document.getElementById('lines-raw');
        return {
          ok: true,
          id,
          ownId: own.id,
          ownLines: own.querySelectorAll('.log-line').length,
          mainLines: main ? main.children.length : 0,
          mainInsideFocused: Boolean(main && main.closest('.device-stage[data-focused="1"]')),
          firstText: own.querySelector('.log-line').textContent.slice(0, 60),
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const own = other.querySelector('[id^="lines-raw--"]');
    return {
      ok: false, id, hasWindow: Boolean(own), lines: own ? own.querySelectorAll('.log-line').length : 0,
      text: String(other.textContent || '').replace(/\s+/g, ' ').slice(0, 200),
    };
  });
  check(
    '[M3b] 非聚焦那一路也有自己的窗口，并且画的是它自己的行（并排）',
    parallel.ok === true,
    JSON.stringify(parallel),
  );

  /* 克隆出来的那一份里**不许有点了没反应的按钮**：摆一排拿不动的控件比没有更糟。
     ⚠️ 白名单 = **已接的域**：搜索/筛选/暂停/全屏/下载/终端/命令输入行，
        以及 `fold-`（收起/展开搜索与筛选）。 */
  const noDeadButtons = await page.evaluate(() => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    if (!other) return { ok: false, reason: '没有非聚焦的那一路' };
    const clone = other.querySelector('[id^="lines-raw--"]');
    const scope = clone ? clone.closest('.log-grid') || clone.parentElement : null;
    if (!scope) return { ok: false, reason: '没有克隆出来的工作区' };
    const allowed = [
      'fold-', 'full-', 'pause-', 'tail-', 'pending-', 'search-', 'regex-', 'prev-', 'next-',
      'exclude-', 'excludeInput-', 'excludeRegex-', 'errorsonly-', 'menu-', 'module-',
      'copy-', 'selectall-', 'clear-', 'download-', 'terminal-', 'cap-',
      /* 命令输入行（dock）：每份工作区各一份，处理函数都是按实例接的。 */
      'cmd', 'observeCmd', 'observeLineEnding', 'observeBackspace',
    ];
    const buttons = Array.from(scope.querySelectorAll('button, a, input, select'))
      /* 「选项」面板里的开关由搜索域现建（已接，按这一份的 store 生效）—— 不在这条白名单里算。 */
      .filter((node) => !(node.closest && node.closest('.pane-menu')))
      .filter((node) => !allowed.some((prefix) => String(node.id || '').startsWith(prefix)))
      .map((node) => String(node.id || node.className || node.tagName));
    return { ok: buttons.length === 0, buttons: buttons.slice(0, 6) };
  });
  check(
    '[M3b] 克隆出来的窗口里没有点了没反应的控件（未接的域不摆按钮）',
    noDeadButtons.ok === true,
    JSON.stringify(noDeadButtons),
  );

  /* 三子窗默认（§4）在克隆里同样成立：阶段折叠 / 原始展开 / 解码折叠（同一套 data-collapsed）。 */
  const clonePanes = await page.evaluate(() => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const state = {};
    for (const id of ['stage', 'raw', 'decoded']) {
      const pane = clone.querySelector(`.log-pane[data-source="${id}"]`);
      state[id] = pane ? String(pane.dataset.collapsed || '0') : 'missing';
    }
    return { ok: state.raw === '0' && state.stage === '1' && state.decoded === '1', state };
  });
  check(
    '[M3b] 克隆里的三子窗默认与主工作区一致（阶段折叠 / 原始展开 / 解码折叠）',
    clonePanes.ok === true,
    JSON.stringify(clonePanes),
  );

  /* 阅读能力不许“看得见窗口、看不见选项”（用户 2026-11-18：「这些窗口怎么全部看不见
     之前『选项』功能了」）：克隆里每一条行流窗都要有**能打开**的「选项」面板，
     而且点其中一项要真的改到这一份的视图（不是摆一个点了没反应的按钮）。
     沿用的偏好可能只展开了原始串口。此时总开关先收起，再一次展开所有筛选行。 */
  if (await page.getAttribute('#foldAll', 'aria-pressed') === 'false') await page.click('#foldAll');
  await page.click('#foldAll');
  const cloneMenu = await page.evaluate(() => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const rows = [];
    for (const id of ['raw', 'decoded']) {
      const pane = clone.querySelector(`.log-pane[data-source="${id}"]`);
      if (!pane) { rows.push({ id, why: '没有这一窗' }); continue; }
      const findRow = pane.querySelector('.pane-find');
      const foldBtn = pane.querySelector('[id^="fold-"]');
      const menuBtn = pane.querySelector('[id^="menu-"]');
      const panel = pane.querySelector('.pane-menu');
      let opened = 0;
      let toggled = false;
      if (menuBtn && panel) {
        menuBtn.click();
        opened = panel.querySelectorAll('button, select, input').length;
        const lineno = Array.from(panel.querySelectorAll('button'))
          .find((one) => one.textContent.trim() === '行号');
        if (lineno) {
          const before = String(lineno.getAttribute('aria-pressed'));
          lineno.click();
          toggled = String(lineno.getAttribute('aria-pressed')) !== before;
        }
        menuBtn.click();
      }
      rows.push({
        id,
        foldBtn: Boolean(foldBtn),
        findShown: Boolean(findRow) && findRow.hidden === false,
        menuBtn: Boolean(menuBtn),
        items: opened,
        toggled,
      });
    }
    return {
      rows,
      ok: rows.length === 2 && rows.every((row) => row.foldBtn && row.findShown
        && row.menuBtn && row.items >= 5 && row.toggled === true),
    };
  });
  check(
    '[M3b] 克隆里的窗口同样能打开「选项」（级别/模块/行号…都在，点了真生效）',
    cloneMenu.ok === true,
    JSON.stringify(cloneMenu),
  );

  /* 「选项」面板不许被窗格的 `overflow: hidden` 裁掉（用户 2026-11-18：“选项里的功能用起来异常”）。
     实测（真浏览器）：窗格压到 120 px 时，面板 164 px 里只有 **35 px** 落在窗格内 ——
     被祖先的 `overflow` 裁掉了 130 px，屏幕上就是个残块。
     ⚠️ 这条只能盯**计算值**：被 `overflow` 裁掉的区域在 `getBoundingClientRect()` 里照样
        按完整盒子返回（实测 rect 一样大，看不出区别），所以“几何上放不放得下”测不出裁剪。 */
  const cloneMenuClip = await page.evaluate(() => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1') || stages[0];
    const pane = other ? other.querySelector('.log-grid[data-stage="preview"] .log-pane[data-source="raw"]') : null;
    const panel = pane ? pane.querySelector('.pane-menu') : null;
    const btn = pane ? pane.querySelector('[id^="menu-raw"]') : null;
    if (!pane || !panel || !btn) return { ok: false, reason: '没有这一窗' };
    const grid = pane.closest('.log-grid');
    const closed = {
      pane: getComputedStyle(pane).overflowY,
      grid: getComputedStyle(grid).overflowY,
    };
    if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
    const open = {
      pane: getComputedStyle(pane).overflowY,
      grid: getComputedStyle(grid).overflowY,
    };
    const out = {
      closed, open, panelH: Math.round(panel.getBoundingClientRect().height),
      ok: open.pane === 'visible' && open.grid === 'visible'
        && panel.getBoundingClientRect().height > 60,
    };
    btn.click();
    return out;
  });
  check(
    '[M3b] 「选项」打开时这一窗与网格放开 overflow（弹层不被裁）',
    cloneMenuClip.ok === true,
    JSON.stringify(cloneMenuClip),
  );

  /* 展开/折叠折叠窗时不许“闪一下”（用户 2026-11-22：单击展开或双击折叠，窗口会闪一下）。
     真因：空态钉住（空的窗只占“标题 + 一行说明”）写在 120 ms 的合并刷新里，而布局提交是
     同步的 ⇒ 展开时这一窗先按份额撑开一大块，下一拍再缩回一行；旁边那扇空窗也被顶开一次。
     判据：从点击那一刻起**逐帧**取样，这一窗任何一帧都不得超过最终高度 + 8 px，
     并且这次变化里真的播了一个缩放动效（用户要的“一个简单的缩放动作”）。 */
  const paneFlicker = await page.evaluate(async () => {
    const stage = Array.from(document.querySelectorAll('.device-stage'))
      .find((row) => row.dataset.focused !== '1') || document.querySelector('.device-stage');
    const pane = stage ? stage.querySelector('.log-pane[data-source="stage"]') : null;
    if (!pane) return { ok: false, why: '没有容器里的阶段窗' };
    const row = pane.querySelector('.pane-row');
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (pane.dataset.collapsed !== '1') {
      if (row) row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((res) => setTimeout(res, 400));
    }
    const frames = [];
    let peakAnimation = 0;
    let stop = false;
    const sample = () => {
      frames.push(Math.round(pane.getBoundingClientRect().height));
      /* 缩放动效只活 160 ms，而单击展开要先等 260 ms（RAIL_CLICK_MS）——
         所以必须在**逐帧**里看，单点取样一定取不到。 */
      peakAnimation = Math.max(peakAnimation, pane.getAnimations().length);
      if (!stop) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    pane.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await new Promise((res) => setTimeout(res, 700));
    stop = true;
    const final = Math.round(pane.getBoundingClientRect().height);
    const peak = frames.length ? Math.max(...frames) : 0;
    const playable = !document.hidden && !reduce;
    const out = {
      ok: pane.dataset.collapsed === '0' && final > 40 && peak <= final + 8
        && (!playable || peakAnimation > 0),
      final, peak, frames: frames.length, animations: peakAnimation, playable,
      collapsed: pane.dataset.collapsed,
    };
    /* 还原现场：这一窗收回去，后面的判据（跟尾/滚轮）按原来的布局跑。 */
    if (row) row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await new Promise((res) => setTimeout(res, 200));
    return out;
  });
  check(
    '[M3b] 展开折叠窗不闪（首帧即终态）并带一个缩放动作',
    paneFlicker.ok === true,
    JSON.stringify(paneFlicker),
  );

  /* 容器里的命令输入行必须**看得见、打得进去**（用户 2026-11-22：“原始串口无法敲回车回显”）。
     两个真因都不是“少写了功能”，而是**从模板照搬了一份不该照搬的状态**：
     ①底栏长在「解码日志」窗格底部，而容器里那一窗默认收起 ⇒ `.cmd-dock` 是 `display:none`；
     ②输入框的 `disabled` 是克隆那一刻模板的值（当时未连接），之后再没人改过。
     判据只看**用户能不能用**：有尺寸、没被禁用，并且和按钮状态一致。 */
  const cloneCmdInput = await page.evaluate(() => {
    const stage = Array.from(document.querySelectorAll('.device-stage'))
      .find((row) => row.dataset.focused !== '1') || document.querySelector('.device-stage');
    const input = stage ? stage.querySelector('[id^="observeCmdInput--"]') : null;
    const send = stage ? stage.querySelector('[id^="observeCmdSend--"]') : null;
    if (!input) return { ok: false, why: '没有容器里的命令框' };
    const rect = input.getBoundingClientRect();
    const visible = rect.width >= 80 && rect.height >= 16;
    /* 位置也按需求 §4 钉住：“原始串口：原工具栏、正文与输入” —— 底栏必须在**原始串口**窗格里，
       不能搬到整份工作区底部（那等于把三子窗契约改成四块，是改需求）。 */
    const foot = stage.querySelector('.pane-foot');
    const host = foot && foot.closest('.log-pane');
    const hostSource = host ? String(host.dataset.source || '') : '';
    return {
      ok: !input.disabled && visible && (send ? send.disabled === input.disabled : true) && hostSource === 'raw',
      disabled: input.disabled, sendDisabled: send ? send.disabled : null,
      w: Math.round(rect.width), h: Math.round(rect.height), hostSource,
    };
  });
  check(
    '[M3b] 命令框在「原始串口」底部、能看见能敲（不是克隆来的 disabled）',
    cloneCmdInput.ok === true,
    JSON.stringify(cloneCmdInput),
  );

  /* 「原始串口」不许被“空态”对待（用户 2026-11-22：“shell 设备不会主动发数据，
     那就不给用户窗口输出字符吗？展示和之前一样的原始串口窗口功能就行”）。
     空态（缩成一行 + 一句“还没有数据”）只适用于**确实不该有东西**的两窗：阶段卡、解码结果。
     判据：容器里的原始串口**没有**那句空态说明、没被 `flex-grow: 0` 钉住、仍是可读的整窗。 */
  const rawPaneKept = await page.evaluate(() => {
    const stage = Array.from(document.querySelectorAll('.device-stage'))
      .find((row) => row.dataset.focused !== '1') || document.querySelector('.device-stage');
    const pane = stage ? stage.querySelector('.log-pane[data-source="raw"]') : null;
    if (!pane) return { ok: false, why: '没有原始串口窗' };
    const hint = pane.querySelector('.pane-empty');
    const grow = getComputedStyle(pane).flexGrow;
    const box = pane.getBoundingClientRect();
    return {
      ok: !hint && grow !== '0' && pane.dataset.collapsed !== '1' && box.height >= 100,
      hasHint: Boolean(hint), hintText: hint ? String(hint.textContent || '').slice(0, 24) : '',
      grow, h: Math.round(box.height), collapsed: pane.dataset.collapsed,
    };
  });
  check(
    '[M3b] 原始串口照旧是整窗（不缩成一行、不弹“这一台还没有数据”）',
    rawPaneKept.ok === true,
    JSON.stringify(rawPaneKept),
  );

  /* 容器每 2 s 重画一次，**不许把整份工作区连根摘掉再挂回去**：
     那会丢焦点（正在输入框里打字时，2 秒一到输入就断了）、丢 `scrollTop`、丢选区。
     用户 2026-11-22：“在 COM10 里面敲回车，3s 内敲 3 下，你看下会看到什么？回显速度非常慢”
     —— 实测就是第一下发出去了，第二、三下落在 BODY 上（`tx` 只涨 1）。
     判据：连按三下回车，每次都要落到命令框上、焦点一次都不能丢，`.log-lines` 还得是**同一个节点**。 */
  const enterBurst = await page.evaluate(async () => {
    const stage = Array.from(document.querySelectorAll('.device-stage'))
      .find((row) => row.dataset.focused !== '1') || document.querySelector('.device-stage');
    const ta = stage ? stage.querySelector('[id^="observeCmdInput--"]') : null;
    const host = stage ? stage.querySelector('.log-lane-host, .log-grid .log-lines') : null;
    const lines = stage ? stage.querySelector('.log-pane[data-source="raw"] .log-lines') : null;
    if (!ta || !lines) return { ok: false, why: '没有命令框或行容器' };
    ta.focus();
    let blurs = 0;
    const onBlur = () => { blurs += 1; };
    ta.addEventListener('blur', onBlur);
    let keys = 0;
    for (let i = 0; i < 3; i += 1) {
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      keys += 1;
      await new Promise((res) => setTimeout(res, 900));   // 覆盖一次 2 s 重画里的前半段
    }
    await new Promise((res) => setTimeout(res, 1200));
    ta.removeEventListener('blur', onBlur);
    const sameNode = stage.querySelector('.log-pane[data-source="raw"] .log-lines') === lines;
    const focused = document.activeElement === ta;
    return { ok: keys === 3 && blurs === 0 && focused && sameNode,
      keys, blurs, focused, sameNode, hostSame: host ? true : null };
  });
  check(
    '[M3b] 容器命令框连按回车不被打断（焦点不丢、行容器没被换成新节点）',
    enterBurst.ok === true,
    JSON.stringify(enterBurst),
  );

  /* 「选项」面板必须贴着它自己的按钮（用户 2026-11-22：“窗口选项怎么发生严重错位”）。
     以整个窗格定位会跑到窗底，以整个窗头定位则会被展开的筛选行推远。
     ⚠️ 这条只能量坐标：错位时面板照样“存在、可见、尺寸正常”，任何“有没有面板”的判据都是绿的。 */
  const menuAnchored = await page.evaluate(() => {
    const stage = Array.from(document.querySelectorAll('.device-stage'))
      .find((row) => row.dataset.focused !== '1') || document.querySelector('.device-stage');
    const pane = stage ? stage.querySelector('.log-pane[data-source="raw"]') : null;
    const btn = pane ? pane.querySelector('[id^="menu-raw"]') : null;
    const panel = pane ? pane.querySelector('.pane-menu') : null;
    if (!pane || !btn || !panel) return { ok: false, why: '没有这一窗的选项按钮' };
    if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
    const b = btn.getBoundingClientRect();
    const p = panel.getBoundingClientRect();
    const box = pane.getBoundingClientRect();
    const out = {
      ok: p.height > 40 && p.top >= b.top - 2 && p.top - b.bottom <= 16 && p.left >= box.left - 2,
      btnTop: Math.round(b.top), btnBottom: Math.round(b.bottom),
      panelTop: Math.round(p.top), panelH: Math.round(p.height),
      paneTop: Math.round(box.top), paneBottom: Math.round(box.bottom),
    };
    btn.click();
    return out;
  });
  check(
    '[M3b] 「选项」面板贴着按钮（不跑到窗格底部）',
    menuAnchored.ok === true,
    JSON.stringify(menuAnchored),
  );

  /* 贴尾与“不许被拽走”（用户 2026-11-18：一有数据就顶一下 / 滚到下面又被顶回最上面）：
     ①容器里的行**按事件到达**接着长（不是每 2 s 从有界缓冲重推一次就停在最旧的 400 行）；
     ②用户滚上去读旧行时，新数据**不许**把他拽回底部；
     ③滚回底部之后又开始跟尾。
     ⚠️ “用户滚上去”必须用**真滚轮**（`page.mouse.wheel`）：容器里跟不跟尾只认用户的滚轮
        （见 `device-workspace` 里的 wheel 监听），`scrollTop = 0` 那种写法是程序改位置，
        分不出“用户想看旧行”还是“我们自己搬了一下”。 */
  const followBox = await page.evaluate(async (wanted) => {
    const stage = Array.from(document.querySelectorAll('.device-stage'))
      .find((row) => row.dataset.instanceId === wanted);
    const el = stage ? stage.querySelector('.log-pane[data-source="raw"] .log-lines') : null;
    if (!el) return null;
    const send = async (tag, count) => {
      for (let index = 0; index < count; index += 1) {
        await fetch('/api/observe/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...await window.fixtureRoute(wanted), mode: 'text', text: `${tag}-${index}`, line_ending: 'crlf',
          }),
        });
      }
    };
    await send('flood', 40);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    el.scrollIntoView({ block: 'center' });
    el.scrollTop = el.scrollHeight;
    const rect = el.getBoundingClientRect();
    return {
      x: Math.round(rect.x + rect.width / 2),
      y: Math.round(rect.y + rect.height / 2),
      client: el.clientHeight,
      scrollH: el.scrollHeight,
    };
  }, second.instanceId);
  const readFollow = () => page.evaluate((wanted) => {
    const stage = Array.from(document.querySelectorAll('.device-stage'))
      .find((row) => row.dataset.instanceId === wanted);
    const el = stage ? stage.querySelector('.log-pane[data-source="raw"] .log-lines') : null;
    if (!el) return { missing: true };
    const rows = el.querySelectorAll('.log-line');
    return {
      rows: rows.length,
      top: Math.round(el.scrollTop),
      h: el.scrollHeight,
      atBottom: el.scrollTop + el.clientHeight >= el.scrollHeight - 8,
      last: String(rows[rows.length - 1]?.textContent || ''),
      gap: Math.round(el.scrollHeight - el.scrollTop - el.clientHeight),
    };
  }, second.instanceId);
  const sendFollow = (tag) => page.evaluate(async (payload) => {
    for (let index = 0; index < 3; index += 1) {
      await fetch('/api/observe/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...await window.fixtureRoute(payload.wanted), mode: 'text', text: `${payload.tag}-${index}`, line_ending: 'crlf',
        }),
      });
    }
  }, { tag, wanted: second.instanceId });
  let cloneFollow = { ok: false, reason: '这一路没有工作区' };
  if (followBox) {
    /* ⚠️ 内容不溢出时“在不在底部”恒为真 ⇒ 全都变成假绿（第一版就是这么绿的）。 */
    const overflows = followBox.scrollH > followBox.client + 40;
    const before = await readFollow();
    await sendFollow('follow-a');
    await page.waitForTimeout(2500);
    const grown = await readFollow();
    await page.mouse.move(followBox.x, followBox.y);
    await page.mouse.wheel(0, -Math.round(followBox.client * 2));
    await page.waitForTimeout(900);
    const parked = await readFollow();
    await sendFollow('follow-b');
    await page.waitForTimeout(2500);
    const stayed = await readFollow();
    await page.mouse.wheel(0, Math.round(followBox.client * 8));
    await page.waitForTimeout(900);
    await sendFollow('follow-c');
    await page.waitForTimeout(2500);
    const tailed = await readFollow();
    cloneFollow = {
      overflows, before, grown, parked, stayed, tailed,
      ok: overflows
        && grown.rows > before.rows && /follow-a/.test(grown.last) && grown.atBottom === true
        && stayed.rows > parked.rows && stayed.h > parked.h && stayed.top < parked.h - 40
        && tailed.atBottom === true && /follow-c/.test(tailed.last),
    };
  }
  check(
    '[M3b] 容器里的原始串口按事件跟尾：滚上去读旧行时不被拽回顶，滚回底部继续跟',
    cloneFollow.ok === true,
    JSON.stringify(cloneFollow),
  );

  /* 已接的域：全屏。点克隆里那一份的「全屏」⇒ 只有这一窗在，再点回来三窗都在；
     主工作区的全屏状态**不受影响**（两份工作区各看各的）。 */
  const cloneFull = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const button = clone.querySelector('[id^="full-raw"]');
    if (!button) return { ok: false, reason: '克隆里没有全屏按钮' };
    const mainBefore = (() => {
      const grid = document.getElementById('logGrid');
      return grid ? String(grid.dataset.fullscreen || '') : '';
    })();
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const visible = Array.from(clone.querySelectorAll('.log-pane'))
      .filter((pane) => getComputedStyle(pane).display !== 'none')
      .map((pane) => String(pane.dataset.source || ''));
    const label = String(button.textContent || '').trim();
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const back = Array.from(clone.querySelectorAll('.log-pane'))
      .filter((pane) => getComputedStyle(pane).display !== 'none')
      .map((pane) => String(pane.dataset.source || ''));
    const mainAfter = (() => {
      const grid = document.getElementById('logGrid');
      return grid ? String(grid.dataset.fullscreen || '') : '';
    })();
    return {
      ok: visible.length === 1 && visible[0] === 'raw' && label === '退出'
        && back.length >= 2 && mainBefore === mainAfter,
      visible, back, label, mainBefore, mainAfter,
    };
  });
  check(
    '[M3b] 克隆里的全屏只作用于它自己（主工作区全屏状态不受影响）',
    cloneFull.ok === true,
    JSON.stringify(cloneFull),
  );

  /* 已接的域：暂停 / 跳尾 / 未读药丸。
     暂停只冻结**这一路自己的画面**，采集与证据落盘照旧；跳尾把冻结期间的行按原顺序补齐。 */
  const clonePause = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const routeId = String(other.dataset.instanceId || '');
    const pane = clone.querySelector('.log-pane[data-source="raw"]');
    const pause = pane ? pane.querySelector('[id^="pause-raw"]') : null;
    const tail = pane ? pane.querySelector('[id^="tail-raw"]') : null;
    const pill = pane ? pane.querySelector('[id^="pending-raw"]') : null;
    const lines = pane ? pane.querySelector('[id^="lines-raw"]') : null;
    if (!pause || !tail || !pill || !lines) {
      return {
        ok: false,
        reason: '克隆里缺少暂停/跳尾/药丸/行容器',
        ids: Array.from((pane || clone).querySelectorAll('[id]'))
          .map((node) => String(node.id || '')).slice(0, 14),
      };
    }
    pause.click();
    const frozen = lines.querySelectorAll('.log-line').length;
    const afterPause = {
      label: String(pause.textContent || '').trim(),
      pressed: pause.getAttribute('aria-pressed'),
    };
    const response = await fetch('/api/observe/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...await window.fixtureRoute(routeId), mode: 'text', text: 'pause-probe', line_ending: 'crlf',
      }),
    });
    /* 等这一路自己的缓冲长大（设备标签上写着行数）：采集在跑，而画面应该冻住。 */
    const tabLines = () => {
      const tab = document.querySelector(
        '#observeInstances .observe-instance[data-instance-id="' + routeId + '"]',
      );
      const match = /(\d+)\s*行/.exec(String((tab || {}).textContent || ''));
      return match ? Number(match[1]) : 0;
    };
    const before = tabLines();
    for (let attempt = 0; attempt < 40 && tabLines() <= before; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    /* 等它自己的 2 s 重画跑过一拍（那一拍会同步新行，也会重写按钮与药丸）。 */
    await new Promise((resolve) => setTimeout(resolve, 2400));
    const frozenNow = lines.querySelectorAll('.log-line').length;
    const pillShown = pill.hidden === false;
    const pillCount = Number(String((pill.querySelector('span') || {}).textContent || '0'));
    tail.click();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const afterTail = lines.querySelectorAll('.log-line').length;
    const pillAfterTail = pill.hidden;
    const stillPaused = String(pause.textContent || '').trim();
    pause.click();   // 复原：继续（后面的判据不指望它停在冻结态）
    await new Promise((resolve) => setTimeout(resolve, 200));
    return {
      ok: Boolean(response.ok)
        && afterPause.label === '继续' && afterPause.pressed === 'true'
        && frozenNow === frozen && pillShown && pillCount > 0
        && afterTail > frozenNow && pillAfterTail === true && stillPaused === '继续',
      sent: Boolean(response.ok), routeId, frozen, frozenNow, pillShown, pillCount,
      afterTail, pillAfterTail, afterPause, stillPaused,
    };
  });
  check(
    '[M3b] 克隆里的暂停只冻结这一路（采集照旧、药丸记账、跳尾补齐）',
    clonePause.ok === true,
    JSON.stringify(clonePause),
  );

  /* 已接的域：搜索只作用于**这一份**（两份工作区的阅读状态互不污染）。 */
  const cloneSearch = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const input = clone.querySelector('[id^="search-raw"]');
    const hits = clone.querySelector('[id^="hits-raw"]');
    const lines = clone.querySelector('[id^="lines-raw"]');
    if (!input || !hits || !lines) return { ok: false, reason: '克隆里没有搜索框/命中计数' };
    const mainInput = document.getElementById('search-raw');
    const mainBefore = String((mainInput || {}).value || '');
    input.value = 'probe';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    let total = 0;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const match = /^(\d+)\/(\d+)$/.exec(String(hits.textContent || '').trim());
      if (match && Number(match[2]) > 0) { total = Number(match[2]); break; }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const marked = lines.querySelectorAll('mark.hit').length;
    const mainAfter = String((mainInput || {}).value || '');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const cleared = String(hits.textContent || '').trim();
    return {
      ok: total > 0 && marked > 0 && mainAfter === mainBefore && cleared === '0/0',
      total, marked, mainBefore, mainAfter, cleared,
    };
  });
  check(
    '[M3b] 克隆里的搜索只改它自己（命中计数与高亮在这一路，主工作区的搜索框不动）',
    cloneSearch.ok === true,
    JSON.stringify(cloneSearch),
  );

  /* 定位高亮（需求 §4）：在克隆里点「下一处命中」⇒ **这一窗**里真的有一行被标成 `data-current`
     且当前序号前进；别的工作区（含主工作区）里的定位标记不动。 */
  const cloneLocate = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const search = clone.querySelector('[id^="search-raw"]');
    const hits = clone.querySelector('[id^="hits-raw"]');
    const next = clone.querySelector('[id^="next-raw"]');
    const lines = clone.querySelector('[id^="lines-raw"]');
    if (!search || !hits || !next || !lines) {
      return { ok: false, reason: '克隆里没有搜索框/上下命中/行容器' };
    }
    const currentOf = (node) => (node
      ? node.querySelectorAll('.log-line[data-current="1"]').length : 0);
    const siblings = stages.filter((stage) => stage !== other);
    const mainBefore = currentOf(document.getElementById('lines-raw'));
    const othersBefore = siblings.map((stage) => currentOf(stage.querySelector('[id^="lines-raw"]')));
    const counter = () => {
      const match = /^(\d+)\/(\d+)$/.exec(String(hits.textContent || '').trim());
      return { first: match ? Number(match[1]) : 0, total: match ? Number(match[2]) : 0 };
    };
    /* 搜索是 120 ms 防抖、页面每 2 s 又会回写没有焦点的框 ⇒ 先聚焦、再按需重打。 */
    let total = 0;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (attempt % 8 === 0) {
        search.focus();
        search.value = 'e';
        search.dispatchEvent(new Event('input', { bubbles: true }));
      }
      const now = counter();
      if (now.total > 1) { total = now.total; break; }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const before = counter().first;
    next.click();
    await new Promise((resolve) => setTimeout(resolve, 320));
    const after = counter().first;
    const marked = currentOf(lines);
    const mainAfter = currentOf(document.getElementById('lines-raw'));
    const othersAfter = siblings.map((stage) => currentOf(stage.querySelector('[id^="lines-raw"]')));
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    return {
      ok: total > 1 && after === before + 1 && marked >= 1
        && mainAfter === mainBefore
        && JSON.stringify(othersBefore) === JSON.stringify(othersAfter),
      total, before, after, marked, mainBefore, mainAfter, othersBefore, othersAfter,
    };
  });
  check(
    '[M3b] 克隆里的「下一处命中」把这一窗的行标成 current，别的工作区标记不动',
    cloneLocate.ok === true,
    JSON.stringify(cloneLocate),
  );

  /* 已接的域：下载与统计指向**这一路自己**的证据（需求 §4：下载/搜索始终属于所属设备）。 */
  const cloneDownload = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const own = String(other.dataset.instanceId || '');
    const link = clone.querySelector('[id^="download-raw"]');
    const stat = clone.querySelector('[id^="stat-raw"]');
    const mainLink = document.getElementById('download-raw');
    if (!link || !stat) return { ok: false, reason: '克隆里没有下载链接/统计' };
    const href = String(link.getAttribute('href') || '');
    const mainHref = mainLink ? String(mainLink.getAttribute('href') || '') : '';
    const state = await (await fetch('/api/state')).json();
    const row = ((state.observe || {}).instances || [])
      .find((one) => String(one.instance_id || '') === own) || {};
    const want = String(row.session_id || '');
    const statText = String(stat.textContent || '');
    return {
      ok: href.includes('/evidence/raw.bin?download=1')
        && want !== '' && href.includes(encodeURIComponent(want))
        && href !== mainHref
        && /(\d+)\s*行/.test(statText),
      own, want, statText, href: href.slice(0, 110), mainHref: mainHref.slice(0, 110),
    };
  });
  check(
    '[M3b] 克隆里的下载指向这一路自己的会话，统计也是这一路的行数',
    cloneDownload.ok === true,
    JSON.stringify(cloneDownload),
  );

  /* 已接的域：终端视图。每个设备容器都要能切自己的终端（需求 §4：功能完整且对等）。 */
  const cloneTerminal = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const pane = clone.querySelector('.log-pane[data-source="raw"]');
    const mainPane = document.getElementById('pane-raw');
    const button = clone.querySelector('[id^="terminal-"]');
    const term = clone.querySelector('[id^="term-raw"]');
    const lines = clone.querySelector('[id^="lines-raw"]');
    if (!pane || !button || !term || !lines) {
      return { ok: false, reason: '克隆里没有终端按钮/终端容器/行容器' };
    }
    const shown = (node) => Boolean(node) && getComputedStyle(node).display !== 'none';
    const mainBefore = String((mainPane || {}).dataset ? mainPane.dataset.terminal || '' : '');
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 400));
    const on = {
      term: shown(term),
      lines: shown(lines),
      pressed: String(button.getAttribute('aria-pressed') || ''),
      rows: clone.querySelectorAll('.term-row').length,
      main: String((mainPane || {}).dataset ? mainPane.dataset.terminal || '' : ''),
    };
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const back = { term: shown(term), lines: shown(lines) };
    return {
      ok: on.term === true && on.lines === false && on.pressed === 'true'
        && on.rows > 0 && on.main === mainBefore && back.term === false && back.lines === true,
      on, back, mainBefore,
    };
  });
  check(
    '[M3b] 克隆里的终端视图只切这一路（主工作区终端状态不变）',
    cloneTerminal.ok === true,
    JSON.stringify(cloneTerminal),
  );

  /* 已接的域：窗口内直接敲键并发送。发送必须落到**这一路自己的实例**（需求 §4 / §7.4）。 */
  const cloneSend = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const routeId = String(other.dataset.instanceId || '');
    const body = clone.querySelector('[id^="lines-raw"]');
    if (!body) return { ok: false, reason: '克隆里没有行容器' };
    const at = { bubbles: true, clientX: 12, clientY: 12, button: 0 };
    body.dispatchEvent(new MouseEvent('mousedown', at));
    body.dispatchEvent(new MouseEvent('mouseup', at));
    let captured = false;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (String(body.dataset.capture || '') === '1') { captured = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (captured) {
      for (const key of ['a', 'b']) {
        body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 120));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    return { ok: captured, routeId, capture: String(body.dataset.capture || '') };
  });
  const keyPosts = (page.__observePosts || []).filter((row) => /\/api\/observe\/keys$/.test(row.url));
  const sentToClone = keyPosts.filter((row) => String(((row.body || {}).instance_id) || '') === cloneSend.routeId);
  check(
    '[M3b] 克隆里直接敲键，发送落到这一路自己的实例',
    cloneSend.ok === true && sentToClone.length >= 1,
    JSON.stringify({
      routeId: cloneSend.routeId,
      posts: keyPosts.slice(-3).map((row) => ({ url: row.url, id: (row.body || {}).instance_id })),
    }),
  );

  /* 命令输入行（dock）也是每份都有：在克隆里发一条文本 ⇒ `/api/observe/send` 带这一路的实例号。 */
  const cloneConsole = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const input = clone.querySelector('[id^="observeCmdInput"]');
    const send = clone.querySelector('[id^="observeCmdSend"]');
    const dock = clone.querySelector('[id^="cmdDock"]');
    if (!input || !send || !dock) {
      return { ok: false, reason: '克隆里没有命令输入行/dock' };
    }
    input.value = 'dock-send-probe';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    send.click();
    await new Promise((resolve) => setTimeout(resolve, 600));
    return { ok: true, routeId: String(other.dataset.instanceId || '') };
  });
  const sendPosts = (page.__observePosts || []).filter((row) => /\/api\/observe\/send$/.test(row.url));
  const dockSent = sendPosts.filter((row) => (
    String(((row.body || {}).instance_id) || '') === cloneConsole.routeId
    && String(((row.body || {}).text) || '').includes('dock-send-probe')
  ));
  check(
    '[M3b] 克隆里的命令输入行发出去的字节也落到这一路自己的实例',
    cloneConsole.ok === true && dockSent.length >= 1,
    JSON.stringify({
      routeId: cloneConsole.routeId,
      posts: sendPosts.slice(-3).map((row) => ({ id: (row.body || {}).instance_id, text: (row.body || {}).text })),
    }),
  );

  /* 子窗折叠（需求 §4）：克隆里双击标题行收起这一窗，收起期间采集照旧；再点一下展开。 */
  const cloneFold = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const routeId = String(other.dataset.instanceId || '');
    const pane = clone.querySelector('.log-pane[data-source="raw"]');
    const row = pane ? pane.querySelector('.pane-row') : null;
    const lines = pane ? pane.querySelector('[id^="lines-raw"]') : null;
    if (!pane || !row || !lines) return { ok: false, reason: '克隆里没有原始串口窗' };
    const shown = (node) => Boolean(node) && getComputedStyle(node).display !== 'none';
    const before = { lines: shown(lines), collapsed: String(pane.dataset.collapsed || '') };
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    const folded = {
      collapsed: String(pane.dataset.collapsed || ''),
      lines: shown(lines),
      head: shown(row),
      tabLines: (() => {
        const tab = document.querySelector(
          '#observeInstances .observe-instance[data-instance-id="' + routeId + '"]',
        );
        const match = /(\d+)\s*行/.exec(String((tab || {}).textContent || ''));
        return match ? Number(match[1]) : 0;
      })(),
    };
    const response = await fetch('/api/observe/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...await window.fixtureRoute(routeId), mode: 'text', text: 'fold-probe', line_ending: 'crlf' }),
    });
    await new Promise((resolve) => setTimeout(resolve, 2400));
    const afterCollect = (() => {
      const tab = document.querySelector(
        '#observeInstances .observe-instance[data-instance-id="' + routeId + '"]',
      );
      const match = /(\d+)\s*行/.exec(String((tab || {}).textContent || ''));
      return match ? Number(match[1]) : 0;
    })();
    pane.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    /* 标签单击有 RAIL_CLICK_MS（260 ms）的“先分清单击/双击”延迟 ⇒ 等到它**真的**展开，
       不拿固定 250 ms 猜时序（那正好差 10 ms，实测会红）。 */
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (pane.dataset.collapsed !== '1') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const unfolded = { collapsed: String(pane.dataset.collapsed || ''), lines: shown(lines) };
    return {
      ok: before.collapsed !== '1' && before.lines === true
        && folded.collapsed === '1' && folded.lines === false && folded.head === true
        && Boolean(response.ok) && afterCollect > folded.tabLines
        && unfolded.collapsed !== '1' && unfolded.lines === true,
      before, folded, afterCollect, unfolded,
    };
  });
  check(
    '[M3b] 克隆里的子窗能收起再展开（收起期间采集照旧）',
    cloneFold.ok === true,
    JSON.stringify(cloneFold),
  );

  /* 布局方向（需求 §4「每个设备容器内部从上到下依次为…」+ 原型）：容器里三子窗**竖排**，
     折叠的收成一条**横向标题带**（不是主工作区那种竖排窄条，也不是横排两栏）。 */
  const stageStack = await page.evaluate(() => Array.from(document.querySelectorAll('.device-stage'))
    .map((stage) => {
      const clone = stage.querySelector('.log-grid[data-stage="preview"]');
      if (!clone) return { id: String(stage.dataset.instanceId || ''), ok: false, why: '没有工作区' };
      const panes = ['stage', 'raw', 'decoded']
        .map((source) => clone.querySelector(`.log-pane[data-source="${source}"]`))
        .filter(Boolean);
      const boxes = panes.map((pane) => {
        const rect = pane.getBoundingClientRect();
        return {
          source: pane.dataset.source, collapsed: pane.dataset.collapsed,
          x: Math.round(rect.x), y: Math.round(rect.y),
          w: Math.round(rect.width), h: Math.round(rect.height),
        };
      });
      const sameLeft = new Set(boxes.map((box) => box.x)).size === 1;
      const increasing = boxes.every((box, index) => index === 0 || box.y > boxes[index - 1].y);
      const cloneWidth = clone.getBoundingClientRect().width;
      const railsHorizontal = boxes.filter((box) => box.collapsed === '1')
        .every((box) => box.h > 18 && box.h < 60 && box.w > cloneWidth * 0.8);
      /* ⚠️ `flexDirection === 'column'` 一条是**不够**的：窗口窄于 1044 px 时页面工作区那条
         `@media (max-width: 1044px) .log-grid { display: grid; 2 列 }` 会把容器的 `display`
         换成 grid，而 `flex-direction` 仍然读作 `column`（在 grid 里它不起作用）——
         于是四个容器里每窗只剩 116 px，而旧判据照样全绿（真机实测出来的假绿）。 */
      const layout = getComputedStyle(clone);
      return {
        id: String(stage.dataset.instanceId || ''),
        flexDirection: layout.flexDirection,
        display: layout.display,
        boxes, sameLeft, increasing, railsHorizontal,
        ok: layout.display === 'flex' && layout.flexDirection === 'column' && boxes.length === 3
          && sameLeft && increasing && railsHorizontal,
      };
    }));
  check(
    '[M3b] 每台容器的三子窗从上到下堆叠，折叠窗是一条横向标题带（不是 2px 竖条）',
    stageStack.length >= 2 && stageStack.every((row) => row.ok === true),
    JSON.stringify(stageStack),
  );

  /* 容器等宽（用户 2026-11-18：「第 4 台比谁都宽」）：`flex-wrap` 的 `flex: 1 1 220px`
     在最后一行会把剩下的几台拉满整行（实测 4 台 = 3 × 273 px + 1 × 836 px）。
     判据：同一次渲染里，各容器的宽度差 ≤ 2 px。 */
  const stageWidths = await page.evaluate(() => {
    const host = document.getElementById('deviceStages');
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const widths = stages.map((stage) => Math.round(stage.getBoundingClientRect().width));
    return {
      widths,
      cols: host ? getComputedStyle(host).gridTemplateColumns : '',
      spread: widths.length ? Math.max(...widths) - Math.min(...widths) : 0,
    };
  });
  check(
    '[M3b] 设备容器等宽（不会有一台被拉满整行）',
    stageWidths.widths.length >= 2 && stageWidths.spread <= 2,
    JSON.stringify(stageWidths),
  );

  /* 设备名只说事实（工程理念：身份未知就写身份未知，不拿适配器型号冒充设备名）。
     未登记的口，容器标题应该是**口**（`socket://…`），不是系统报的 USB 桥名字。 */
  const stageHeads = await page.evaluate(() => Array.from(document.querySelectorAll('.device-stage'))
    .map((stage) => String((stage.querySelector('.device-stage-head') || {}).textContent || '').trim()));
  check(
    '[M3b] 容器标题不拿 USB 桥型号冒充设备名（未登记的口就写口）',
    stageHeads.length >= 2
      && stageHeads.every((text) => !/USB to UART|USB-SERIAL|CP210|FT232/i.test(text)),
    JSON.stringify(stageHeads),
  );

  /* 分栏拖拽（需求 §4「原窗口完整能力」）：克隆容器里也要能拖分隔条改两窗大小。
     容器里三窗是竖排的 ⇒ 拖的是上下（高度），不是左右。
     这里验三件事：①这一份真的**有可拖的分隔条**（引擎按实例摆了，不是 hidden 的空壳）；
     ②拖完这一份相邻两窗的尺寸权重变了；③**主工作区与另一份工作区的尺寸一点没动**。
     ⚠️ 拖动用**真鼠标**（`page.mouse`）而不是合成 PointerEvent：分隔条靠指针捕获与位移阈值，
     合成事件不经过浏览器的捕获流程，测不出“真的能拖”。 */
  const cloneSplitProbe = await page.evaluate(() => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const bars = Array.from(clone.querySelectorAll('.split-bar')).filter((bar) => !bar.hidden);
    if (!bars.length) return { ok: false, reason: '这一份没有可拖的分隔条' };
    const bar = bars[0];
    bar.scrollIntoView({ block: 'center' });
    const rect = bar.getBoundingClientRect();
    const growOf = (scope) => Array.from(scope.querySelectorAll('.log-pane[data-source]'))
      .map((pane) => `${String(pane.dataset.source || '')}:${String(pane.style.flexGrow || '')}`);
    return {
      ok: true,
      x: Math.round(rect.left + Math.max(2, rect.width / 2)),
      y: Math.round(Math.max(6, Math.min(rect.top + Math.max(2, rect.height / 2), window.innerHeight - 6))),
      barWidth: Math.round(rect.width),
      cloneWidth: Math.round(clone.getBoundingClientRect().width),
      before: growOf(clone),
      pageBefore: Array.from(document.querySelectorAll('#logGrid > .log-pane[data-source]'))
        .map((pane) => `${String(pane.dataset.source || '')}:${String(pane.style.flexGrow || '')}`),
      othersBefore: stages.filter((stage) => stage !== other).map((stage) => {
        const root = stage.querySelector('.log-grid[data-stage="preview"]');
        return root ? growOf(root) : [];
      }),
    };
  });
  if (cloneSplitProbe.ok === true) {
    await page.mouse.move(cloneSplitProbe.x, cloneSplitProbe.y);
    await page.mouse.down();
    /* 竖向拖动：容器里三窗是上下堆叠的（`flex-direction: column`）。 */
    await page.mouse.move(cloneSplitProbe.x, cloneSplitProbe.y + 60, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(1300);   // 行内排布每 2 s 也会重算：等一拍确认宽度是“留下来的”
  }
  const cloneSplitAfter = await page.evaluate(() => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return {};
    const growOf = (scope) => Array.from(scope.querySelectorAll('.log-pane[data-source]'))
      .map((pane) => `${String(pane.dataset.source || '')}:${String(pane.style.flexGrow || '')}`);
    return {
      after: growOf(clone),
      pageAfter: Array.from(document.querySelectorAll('#logGrid > .log-pane[data-source]'))
        .map((pane) => `${String(pane.dataset.source || '')}:${String(pane.style.flexGrow || '')}`),
      othersAfter: stages.filter((stage) => stage !== other).map((stage) => {
        const root = stage.querySelector('.log-grid[data-stage="preview"]');
        return root ? growOf(root) : [];
      }),
    };
  });
  const cloneSplit = {
    ok: cloneSplitProbe.ok === true
      && Array.isArray(cloneSplitAfter.after)
      && (cloneSplitProbe.before.filter((row, index) => row !== cloneSplitAfter.after[index]).length >= 2
        /* 容器只有 ~600 px：右拖 90 px 会把左边那一窗拖到小于最小可用宽度 ⇒ 产品把
           它收成标签（`flexGrow` 归 0）。这也是“拖动真的生效”的合法结果，不能只认
           改宽度的那一种。 */
        || cloneSplitProbe.before.some((row, index) => !row.endsWith(':0')
          && String(cloneSplitAfter.after[index] || '').endsWith(':0')))
      && JSON.stringify(cloneSplitProbe.pageBefore) === JSON.stringify(cloneSplitAfter.pageAfter)
      && JSON.stringify(cloneSplitProbe.othersBefore) === JSON.stringify(cloneSplitAfter.othersAfter),
    reason: cloneSplitProbe.reason || '',
    barWidth: cloneSplitProbe.barWidth,
    cloneWidth: cloneSplitProbe.cloneWidth,
    before: cloneSplitProbe.before,
    after: cloneSplitAfter.after,
    pageBefore: cloneSplitProbe.pageBefore,
    pageAfter: cloneSplitAfter.pageAfter,
  };
  check(
    '[M3b] 克隆容器里的分隔条真的能拖（只改这一份的宽度，主工作区与另一路不动）',
    cloneSplit.ok === true,
    JSON.stringify(cloneSplit),
  );

  /* 半行与 CR/LF（需求 §4）：设备分两次吐出同一行（先 `QZ`、后 `\r\n`）⇒ 补齐后只成**一行**，
     既不丢字也不多出空行；随后的设备行紧接在它后面（顺序不乱）。都发生在**这一路自己的窗口**里。
     ⚠️ 行视图是**行缓冲**的：半行在补齐之前不单独占一行（基线行为，这里不另立新规）。 */
  const cloneHalf = await page.evaluate(async () => {
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const other = stages.find((stage) => stage.dataset.focused !== '1');
    const clone = other ? other.querySelector('.log-grid[data-stage="preview"]') : null;
    if (!clone) return { ok: false, reason: '没有克隆出来的工作区' };
    const routeId = String(other.dataset.instanceId || '');
    const lines = clone.querySelector('[id^="lines-raw"]');
    if (!lines) return { ok: false, reason: '克隆里没有行容器' };
    const send = async (hex) => {
      const response = await fetch('/api/observe/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...await window.fixtureRoute(routeId), mode: 'text', text: '@@RAW ' + hex, line_ending: 'crlf',
        }),
      });
      return response.status;
    };
    const texts = () => Array.from(lines.querySelectorAll('.log-line'))
      .map((row) => String(row.textContent || ''));
    /* 等这一行真的画出来（最多 ~3 s）：设备回吐与 SSE 到达都不是同一拍。 */
    const waitFor = async (token) => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (texts().some((text) => text.includes(token))) return true;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return false;
    };
    const halfStatus = await send('515a');          // QZ —— 半行，不换行
    const closeStatus = await send('0d0a');         // 补 \r\n（这一行到此收尾）
    await waitFor('QZ');
    const nextStatus = await send('594b0d0a');      // YK\r\n
    await waitFor('YK');
    const later = texts();
    const qzIndex = later.findIndex((text) => text.includes('QZ'));
    const ykIndex = later.findIndex((text) => text.includes('YK'));
    const qzLines = later.filter((text) => text.includes('QZ'));
    const blankAfter = later.slice(Math.max(0, qzIndex)).filter((text) => text.trim() === '').length;
    return {
      ok: qzIndex >= 0 && qzLines.length === 1 && qzLines[0].trim() === 'QZ'
        && ykIndex === qzIndex + 1 && blankAfter === 0,
      qzIndex, ykIndex, qzLines, blankAfter,
      status: { half: halfStatus, close: closeStatus, next: nextStatus },
      tail: later.slice(-4).map((text) => text.slice(0, 40)),
    };
  });
  check(
    '[M3b] 半行与 CR/LF：分两次到达的一行只成一行（不丢字、不多出空行），后一行紧接其后',
    cloneHalf.ok === true,
    JSON.stringify(cloneHalf),
  );

  /* ---- 新 §7.4 验收矩阵：**逐台设备容器内**直接测搜索 / 选项 / 终端 / 发送。
     不能只对“唯一主工作区”测一次；未连接设备的空页面截图也不算证明。 */
  const parity = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const rows = [];
    for (const stage of stages) {
      const id = String(stage.dataset.instanceId || '');
      const clone = stage.querySelector('.log-grid[data-stage="preview"]');
      if (!clone) { rows.push({ id, ok: false, why: '这一路没有自己的工作区' }); continue; }
      const raw = clone.querySelector('.log-pane[data-source="raw"]');
      const lines = raw ? raw.querySelector('[id^="lines-raw"]') : null;
      const search = raw ? raw.querySelector('[id^="search-raw"]') : null;
      const hits = raw ? raw.querySelector('[id^="hits-raw"]') : null;
      const menuBtn = raw ? raw.querySelector('[id^="menu-raw"]') : null;
      const panel = raw ? raw.querySelector('[id^="panel-raw"]') : null;
      const termBtn = raw ? raw.querySelector('[id^="terminal-"]') : null;
      const term = raw ? raw.querySelector('[id^="term-raw"]') : null;
      const cmdInput = clone.querySelector('[id^="observeCmdInput"]');
      const cmdSend = clone.querySelector('[id^="observeCmdSend"]');
      if (!raw || !lines || !search || !hits || !menuBtn || !panel || !termBtn || !term
        || !cmdInput || !cmdSend) {
        rows.push({ id, ok: false, why: '控件不全' });
        continue;
      }
      const shown = (node) => Boolean(node) && getComputedStyle(node).display !== 'none';
      /* ① 先等这一路**真的画上了行**，再谈命中：容器刚克隆出来、SSE 快照还没到时行数是 0，
         此时去搜必然「0/0」。等不到就说清楚是等超时，而不是悄悄判成“搜不到”。 */
      let painted = 0;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        painted = lines.querySelectorAll('.log-line').length;
        if (painted > 0) break;
        await sleep(200);
      }
      if (painted === 0) { rows.push({ id, ok: false, why: '这一路窗口里一行都没画出来' }); continue; }
      /* ② 搜索：命中计数 >0，且行里出现 mark.hit
         ⚠️ 两条都要照顾：①先 `focus()` 再赋值（与真实输入一致）；②搜索是 120 ms 防抖，
         而页面每 2 s 的指示器刷新会把**没有焦点**的框回写成模型旧值 —— 合成事件偶尔正好
         压上那一拍，条件就被抹掉（实测间歇性判红）。所以每 ~1.6 s 重打一次，直到生效。
         用户真打字时不会遇到：有焦点时产品有保护。 */
      let total = 0;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (attempt % 8 === 0) {
          search.focus();
          search.value = 'e';
          search.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const match = /^(\d+)\/(\d+)$/.exec(String(hits.textContent || '').trim());
        if (match && Number(match[2]) > 0) { total = Number(match[2]); break; }
        await sleep(200);
      }
      const marked = lines.querySelectorAll('mark.hit').length;
      /* ② 选项：面板能开、里面有开关，点「行号」真的改到这一窗的前缀属性 */
      menuBtn.click();
      await sleep(150);
      const menuOpen = panel.hidden === false;
      const menuButtons = panel.querySelectorAll('button').length;
      const prefixBefore = String(lines.dataset.prefix || '');
      const lnBtn = Array.from(panel.querySelectorAll('button'))
        .find((one) => String(one.textContent || '').trim() === '行号');
      if (lnBtn) lnBtn.click();
      await sleep(150);
      const prefixAfter = String(lines.dataset.prefix || '');
      if (lnBtn) lnBtn.click();
      await sleep(100);
      menuBtn.click();
      /* ③ 终端：切过去看得见终端、行视图让位，再切回来 */
      termBtn.click();
      await sleep(250);
      const termOn = shown(term) && !shown(lines);
      termBtn.click();
      await sleep(200);
      const termBack = !shown(term) && shown(lines);
      /* ④ 发送：命令输入行发一条，落到这一路的实例（请求体在 Node 侧断言） */
      search.value = '';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      cmdInput.value = 'parity-' + id;
      cmdInput.dispatchEvent(new Event('input', { bubbles: true }));
      cmdSend.click();
      await sleep(500);
      rows.push({
        id, ok: total > 0 && marked > 0 && menuOpen && menuButtons >= 8
          && prefixAfter !== prefixBefore && termOn && termBack,
        total, marked, menuOpen, menuButtons, prefixBefore, prefixAfter, termOn, termBack,
      });
    }
    return rows;
  });
  const paritySends = (page.__observePosts || []).filter((row) => /\/api\/observe\/send$/.test(row.url));
  const parityMissing = parity.filter((row) => (
    !paritySends.some((post) => String(((post.body || {}).instance_id) || '') === row.id
      && String(((post.body || {}).text) || '') === `parity-${row.id}`)
  )).map((row) => row.id);
  check(
    '[M3b] §7.4 矩阵：每台设备容器内搜索 / 选项 / 终端都真的可用',
    parity.length >= 2 && parity.every((row) => row.ok === true),
    JSON.stringify(parity),
  );
  check(
    '[M3b] §7.4 矩阵：每台设备容器内的发送都落到各自实例',
    parity.length >= 2 && parityMissing.length === 0,
    JSON.stringify({ missing: parityMissing }),
  );
  await shot(page, 'desktop-09-device-parity.png');

  /* ---- 聚焦来回：各容器的搜索条件与折叠状态保持（需求 §4「聚焦只改布局与可见范围」）。 */
  const focusRoundTrip = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const snapshot = () => Array.from(document.querySelectorAll('.device-stage')).map((stage) => {
      const clone = stage.querySelector('.log-grid[data-stage="preview"]');
      const raw = clone ? clone.querySelector('.log-pane[data-source="raw"]') : null;
      const search = raw ? raw.querySelector('[id^="search-raw"]') : null;
      return {
        id: String(stage.dataset.instanceId || ''),
        query: String((search || {}).value || ''),
        collapsed: String((raw || {}).dataset ? raw.dataset.collapsed || '' : ''),
      };
    });
    /* 先给每一路留一个可辨认的条件：搜索词 + 解码窗收起。 */
    for (const stage of Array.from(document.querySelectorAll('.device-stage'))) {
      const clone = stage.querySelector('.log-grid[data-stage="preview"]');
      if (!clone) continue;
      const raw = clone.querySelector('.log-pane[data-source="raw"]');
      const search = raw ? raw.querySelector('[id^="search-raw"]') : null;
      if (search) {
        /* ⚠️ 先 focus 再赋值：与真实输入一致。不聚焦时，每 2 s 的指示器刷新会把
           输入框回写成模型里的旧值（产品本身对“正在输入”有保护，测试也要模拟真输入）。
         ⚠️ 而且**要等这一路的条件真落地**再改下一路：搜索是 120 ms 防抖，若在
           防抖窗口里被回写抹掉，模型就停在空串上，后面整段判据都会白跑。 */
        let landed = false;
        for (let attempt = 0; attempt < 12 && !landed; attempt += 1) {
          search.focus();
          search.value = 'keep-me';
          search.dispatchEvent(new Event('input', { bubbles: true }));
          for (let wait = 0; wait < 8; wait += 1) {
            await sleep(120);
            const hits = clone.querySelector('[id^="hits-raw"]');
            const match = /^(\d+)\/(\d+)$/.exec(String((hits || {}).textContent || '').trim());
            if (match && Number(match[2]) > 0) { landed = true; break; }
          }
        }
      }
      const decoded = clone.querySelector('.log-pane[data-source="decoded"]');
      if (decoded && decoded.dataset.collapsed !== '1') {
        const row = decoded.querySelector('.pane-row');
        if (row) row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      }
    }
    await sleep(400);
    const before = snapshot();
    /* 清单每 2 s 重画一次：先等它把**两路都画出来**再找“另一条”，
       不要拿“此刻恰好只有一条”当成“没有另一条可切”。 */
    let tabs = [];
    for (let attempt = 0; attempt < 30; attempt += 1) {
      tabs = Array.from(document.querySelectorAll('#observeInstances .observe-instance'));
      if (tabs.length >= 2) break;
      await sleep(200);
    }
    const other = tabs.find((tab) => tab.dataset.focused !== '1');
    if (!other) return { ok: false, reason: '没有另一条可切的', tabs: tabs.length };
    const originalFocused = tabs.find((tab) => tab.dataset.focused === '1');
    other.click();
    await sleep(1200);
    if (originalFocused) originalFocused.click();
    await sleep(1200);
    const after = snapshot();
    const same = before.length === after.length && before.every((row, index) => (
      row.id === after[index].id && row.query === after[index].query
      && row.collapsed === after[index].collapsed
    ));
    const kept = before.every((row) => row.query === 'keep-me');
    return { ok: same && kept, before, after };
  });
  check(
    '[M3b] 聚焦来回：各容器的搜索条件与折叠状态都保持',
    focusRoundTrip.ok === true,
    JSON.stringify(focusRoundTrip),
  );

  /* ---- 多列（需求 §4）：再接一到两台替身设备，确认“三至六台继续按容器排列、容器内部顺序一致”。 */
  const moreDevices = await page.evaluate(async () => {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const seen = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const state = await (await fetch('/api/state')).json();
      const used = ((state.observe || {}).instances || [])
        .filter((row) => row.holding)
        .map((row) => String(row.port || '').toUpperCase());
      const cards = Array.from(document.querySelectorAll('#sniffCards .sniff-card[data-key]'))
        .map((card) => ({
          num: Number(String((card.querySelector('.sniff-num') || {}).textContent || '').replace('#', '')) || 0,
          port: String((card.querySelector('.sniff-port') || {}).textContent || '').trim(),
        }))
        .filter((card) => card.port && !used.includes(card.port.toUpperCase()));
      if (!cards.length) break;
      const response = await fetch('/api/observe/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ device: { scan_seq: cards[0].num, port: cards[0].port } }),
      });
      seen.push({ port: cards[0].port, status: response.status });
      await sleep(900);
    }
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const stages = document.querySelectorAll('.device-stage').length;
      if (stages >= 3) break;
      await sleep(250);
    }
    const stages = Array.from(document.querySelectorAll('.device-stage'));
    const ordered = stages.map((stage) => {
      const panes = Array.from(stage.querySelectorAll('.log-pane[data-source]'))
        .map((pane) => String(pane.dataset.source || ''));
      return { id: String(stage.dataset.instanceId || ''), panes, own: Boolean(stage.querySelector('[id^="lines-raw--"]')) };
    });
    return {
      tried: seen,
      stages: stages.length,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      everyOwnWindow: ordered.every((row) => row.own === true),
      /* 每个容器的三子窗顺序一致：raw 在 stage 之后、decoded 在 raw 之后。 */
      orderOk: ordered.every((row) => {
        const iStage = row.panes.indexOf('stage');
        const iRaw = row.panes.indexOf('raw');
        const iDecoded = row.panes.indexOf('decoded');
        return iStage >= 0 && iRaw > iStage && iDecoded > iRaw;
      }),
      ordered,
    };
  });
  if (moreDevices.stages >= 3) {
    check(
      '[M3b] 三台以上按容器排列（每台一块、容器内三子窗顺序一致、不撑宽）',
      moreDevices.everyOwnWindow === true && moreDevices.orderOk === true
        && moreDevices.overflow <= 2,
      JSON.stringify({ tried: moreDevices.tried, stages: moreDevices.stages, overflow: moreDevices.overflow, orderOk: moreDevices.orderOk, everyOwnWindow: moreDevices.everyOwnWindow }),
    );
    await shot(page, 'desktop-10-three-devices.png');
  } else {
    /* 本机替身只暴露两个口：三台以上**明确记为未验证**（不拿跳过冒充通过）。 */
    console.log('      NOTE：本机替身只暴露 ' + moreDevices.stages + ' 个口 ⇒ 「三台以上按容器排列」未在此处验证'
      + '（需求 §4 的六路容量由 D3 六路替身负载覆盖）');
  }
  /* 收尾：把刚多加的那几路停掉，后面的判据仍按两路来。 */
  await page.evaluate(async () => {
    const state = await (await fetch('/api/state')).json();
    const rows = ((state.observe || {}).instances || []).filter((row) => row.holding);
    const keep = rows.slice(0, 2).map((row) => String(row.instance_id || ''));
    for (const row of rows) {
      const id = String(row.instance_id || '');
      if (!id || keep.includes(id)) continue;
      await fetch('/api/observe/disconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instance_id: id }),
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  });

  // ---- 逐路切看（M4）：点清单里另一路 ⇒ 页面默认跟到那一路（服务端只换指向，不碰串口）
  /* ⚠️ 清单每 2 s 重画一次（`replaceChildren`）：量之前先等它**真的有两行**，
     否则会撞在重画的空档上，看起来像“没有第二条可切的”。 */
  try {
    await page.waitForFunction(
      () => document.querySelectorAll('#observeInstances .observe-instance').length >= 2,
      null, { timeout: 15000 },
    );
  } catch (error) { /* 下面那条判据会说清楚 */ }
  const switched = await page.evaluate(async () => {
    const rows = Array.from(document.querySelectorAll('#observeInstances .observe-instance'));
    const other = rows.find((row) => row.dataset.focused !== '1');
    if (!other) return { ok: false, reason: '没有第二条可切的', rows: rows.length };
    const wanted = String(other.dataset.instanceId || '');
    other.click();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const state = await (await fetch('/api/state')).json();
      const shown = String(((state.observe || {}).instance_id) || '');
      if (shown === wanted) return { ok: true, wanted, shown };
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { ok: false, wanted, reason: '切看之后默认实例没跟过去' };
  });
  check('点清单里另一路即切看那一路', switched.ok === true, JSON.stringify(switched));
  let focusedNow = '';
  try {
    await page.waitForFunction(
      (wanted) => {
        const row = document.querySelector(
          '#observeInstances .observe-instance[data-instance-id="' + wanted + '"]',
        );
        return row && row.dataset.focused === '1' && row.getAttribute('aria-selected') === 'true';
      },
      switched.wanted, { timeout: 15000 },
    );
    focusedNow = switched.wanted;
  } catch (error) {
    focusedNow = '';
  }
  check('清单上标出“正在看的那一路”（aria-selected）', Boolean(focusedNow), focusedNow);

  // ---- 键盘：方向键走到哪个 tab 就切看哪一路（tablist 的自动激活）
  const arrowed = await page.evaluate(async () => {
    const host = document.getElementById('observeInstances');
    if (!host) return { ok: false, reason: '没有清单容器' };
    const tabs = Array.from(host.querySelectorAll('.observe-instance'));
    const index = tabs.findIndex((tab) => tab.dataset.focused === '1');
    if (index < 0 || tabs.length < 2) return { ok: false, reason: '没有两条可选' , tabs: tabs.length };
    const expected = String(tabs[(index + 1) % tabs.length].dataset.instanceId || '');
    tabs[index].focus();
    tabs[index].dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowRight', bubbles: true, cancelable: true,
    }));
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const state = await (await fetch('/api/state')).json();
      const shown = String(((state.observe || {}).instance_id) || '');
      if (shown === expected) {
        const active = document.activeElement;
        const focusOk = Boolean(active && active.dataset)
          && String(active.dataset.instanceId || '') === expected;
        return { ok: true, expected, focusOk };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { ok: false, expected, reason: '方向键之后默认实例没跟过去' };
  });
  check('[M4-tabs] 方向键能切看下一路', arrowed.ok === true, JSON.stringify(arrowed));
  check(
    '[M4-tabs] 重画之后焦点仍停在刚切到的那一路（键盘不丢位）',
    arrowed.focusOk === true,
    JSON.stringify(arrowed),
  );

  const released = await page.evaluate(async (wanted) => {
    const stop = document.querySelector(
      '#observeInstances .observe-instance-stop[data-instance-id="' + wanted + '"]',
    );
    if (!stop) return { ok: false, reason: '没有这一路的断开按钮', others: [] };
    stop.click();
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const state = await (await fetch('/api/state')).json();
      const rows = ((state.observe || {}).instances) || [];
      const mine = rows.find((item) => String(item.instance_id || '') === wanted);
      if (mine && !mine.holding) {
        const others = rows
          .filter((item) => String(item.instance_id || '') !== wanted && item.holding)
          .map((item) => String(item.instance_id || ''));
        return { ok: true, others };
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return { ok: false, reason: '点了 ✕ 之后这一路还握着口', others: [] };
  }, second.instanceId);
  check('点清单行的 ✕ 只断开那一路（页面上就能逐路收口）', released.ok === true, JSON.stringify(released));
  check('被断开那一路之外仍有路在跑（不连坐）', (released.others || []).length >= 1, JSON.stringify(released));
  let backToSingle = false;
  try {
    await page.waitForFunction(
      () => {
        const host = document.getElementById('observeInstances');
        return host && host.hidden === true;
      },
      null, { timeout: 30000 },
    );
    backToSingle = true;
  } catch (error) {
    backToSingle = false;
  }
  check('只剩一路时清单又收起来（第一路仍连着）', backToSingle, '');

  // ---- 联合回看（MULTIOBS / M5）：两路同时看过 ⇒ 离线诊断里能把那一次读回来
  await page.click('.mode-btn[data-mode="offline"]');
  let joint = { options: 0, text: '' };
  try {
    await page.waitForFunction(
      () => {
        const line = document.getElementById('jointLine');
        const pick = document.getElementById('jointPick');
        return Boolean(line) && !line.hidden && Boolean(pick) && pick.options.length >= 1;
      },
      null, { timeout: 20000 },
    );
    joint = await page.evaluate(() => {
      const pick = document.getElementById('jointPick');
      return {
        options: pick.options.length,
        text: Array.from(pick.options).map((option) => option.textContent).join(' | '),
      };
    });
  } catch (error) {
    joint = { options: 0, text: '' };
  }
  check('[M5-joint] 离线诊断里出现联合观察清单（两路同时看过的那一次）', joint.options >= 1, JSON.stringify(joint));

  await page.click('#jointLoad');  let jointDetail = { members: 0, head: '', kind: '' };
  try {
    await page.waitForFunction(
      () => document.querySelectorAll('#jointDetail .joint-member').length >= 2,
      null, { timeout: 20000 },
    );
    jointDetail = await page.evaluate(() => {
      const head = document.querySelector('#jointDetail .joint-head');
      return {
        members: document.querySelectorAll('#jointDetail .joint-member').length,
        head: String((head || {}).textContent || ''),
        kind: String(((head || {}).dataset || {}).kind || ''),
        downloads: Array.from(document.querySelectorAll('#jointDetail .joint-member-download'))
          .map((link) => String(link.getAttribute('href') || '')),
        times: document.querySelectorAll('#jointDetail .joint-time').length,
        timeText: String(((document.querySelector('#jointDetail .joint-time') || {}).textContent) || ''),
      };
    });
  } catch (error) {
    jointDetail = { members: 0, head: '', kind: '', downloads: [], times: 0, timeText: '' };
  }
  check(
    '[M5-joint] 联合详情列出每一路，并说出这次该怎么解释（四种结论之一）',
    jointDetail.members >= 2 && Boolean(jointDetail.kind),
    JSON.stringify(jointDetail),
  );
  check(
    '[M5-joint] 每一路都能单独导出（链接带自己的会话号与 raw.bin，不合并成一个文件）',
    (jointDetail.downloads || []).length >= 2
      && jointDetail.downloads.every((href) => href.includes('/evidence/raw.bin?download=1'))
      && new Set(jointDetail.downloads).size === jointDetail.downloads.length,
    JSON.stringify(jointDetail.downloads),
  );
  check(
    '[M5-joint] 时间对照列出每一路（从最早那一路起算）',
    jointDetail.times >= 2 && /\+\d+s/.test(String(jointDetail.timeText)),
    JSON.stringify({ times: jointDetail.times, text: jointDetail.timeText }),
  );
  /* 离线同结构回看（需求 §7.4）：每一路都是一块与实时一致的**设备容器**，
     不是一排无结构的文字行。 */
  const jointStructure = await page.evaluate(() => {
    const members = Array.from(document.querySelectorAll('#jointDetail .joint-members.device-stages > li'));
    return {
      count: members.length,
      cards: members.filter((row) => row.classList.contains('device-stage')).length,
      eachHasMore: members.every((row) => Boolean(row.querySelector('.joint-member-download'))),
      /* 各路时间对照统一时基。 */
      times: document.querySelectorAll('#jointDetail .joint-time').length,
    };
  });
  check(
    '[M5-joint] 离线回看与实时同一套设备容器结构（每路一块、各带下载，另有一段时间对照）',
    jointStructure.count >= 2 && jointStructure.cards === jointStructure.count
      && jointStructure.eachHasMore === true && jointStructure.times >= 2,
    JSON.stringify(jointStructure),
  );
  const jointBundle = await page.evaluate(() => {
    const link = document.querySelector('#jointDetail .joint-bundle');
    if (!link) return { ok: false, reason: '没有导出整包入口' };
    const href = String(link.getAttribute("href") || "");
    return {
      ok: /\/api\/observe\/joints\/.+\/bundle$/.test(href) && link.hasAttribute("download"),
      href: href.slice(0, 90),
    };
  });
  check(
    '[M5-joint] 选中联合会话后能“导出整包”（链接指向这次联合观察）',
    jointBundle.ok === true,
    JSON.stringify(jointBundle),
  );
  await shot(page, 'desktop-06-joint-review.png');
  await page.click('.mode-btn[data-mode="live"]');


  // ⚠️ 收尾必须**断开**：串口 owner 是**服务端**唯一的（一个进程只握着一条口），
  // 而窄屏那一段是**同一个服务**的另一个上下文 —— 桌面段不放手，窄屏段就连不上
  // （实测：窄屏那条一直等“连接按钮可用”，因为服务端此刻已经连着了）。
  await page.click('#observeDisconnect');
  await page.waitForFunction(
    () => !(document.getElementById('observeState') || {}).textContent.includes('已连接'),
    null, { timeout: 30000 },
  );
  check('桌面这一段结束后已断开（把串口让给下一段）', true);

  check('浏览器控制台没有报错（页面没有静默失败）', problems.length === 0, problems.slice(0, 3).join(' | '));
  await context.close();
}

async function runNarrow(browser) {
  section('2. 窄屏视口 390×844：不溢出 / 入口可点 / 卡片满行 / 窄屏也能连上');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
  const page = await context.newPage();
  page.setDefaultTimeout(60000);
  const problems = [];
  page.on('pageerror', (error) => problems.push('pageerror: ' + error.message));

  await page.goto(url, { waitUntil: 'load' });
  const width = await page.evaluate(() => window.innerWidth);
  check('视口真的是 390（窄屏这件事真的量到了）', width === 390, String(width));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  check('页面没有横向溢出', overflow <= 2, String(overflow));

  for (const mode of ['auto', 'live', 'offline']) {
    const button = page.locator('.mode-btn[data-mode="' + mode + '"]');
    const visible = await button.isVisible();
    check('窄屏下入口可见：' + mode, visible);
    if (visible) {
      await button.click();
      check('窄屏下入口可点：' + mode, true);
    }
  }
  await page.click('.mode-btn[data-mode="live"]');
  check('窄屏下设备面板可见', await page.locator('#deviceBar').isVisible());
  check('窄屏下串口参数行可见', await page.locator('#serialRow').isVisible());
  await shot(page, 'narrow-01-live.png');

  await page.click('#sniffBtn');
  await page.waitForSelector('#sniffCards .sniff-card:not(.pending) input:enabled', { timeout: 90000 });
  const widths = await page.evaluate(() => {
    const host = document.getElementById('sniffCards');
    const card = host ? host.querySelector('.sniff-card') : null;
    return {
      host: host ? host.getBoundingClientRect().width : 0,
      card: card ? card.getBoundingClientRect().width : 0,
    };
  });
  check('窄屏端口选项限制在容器内',
    widths.host > 0 && widths.card > 0 && widths.card <= widths.host, JSON.stringify(widths));
  const overflowAfter = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth);
  check('嗅探之后仍然没有横向溢出', overflowAfter <= 2, String(overflowAfter));
  await shot(page, 'narrow-02-sniffed.png');

  const narrowCard = (expectedPort ? await cardByPort(page, expectedPort) : null)
    || page.locator('#sniffCards .sniff-card').first();
  /* ⚠️ 多选之后卡片是切换勾选：先清空上一屏留下的勾选，这一屏只连一台。 */
  await clearCardSelection(page);
  await narrowCard.click();
  try {
    await page.waitForFunction(
      () => {
        const button = document.getElementById('observeConnect');
        return Boolean(button) && !button.disabled;
      },
      null, { timeout: 20000 },
    );
    check('窄屏下选中卡片后连接按钮可用', true);
  } catch (error) {
    check('窄屏下选中卡片后连接按钮可用', false, JSON.stringify(await diagnostics(page)));
    throw error;
  }
  await page.click('#observeConnect');
  await waitForText(page, 'observeState', '已连接', 40000);
  check('窄屏下也能连上', true);
  const overflowConnected = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth);
  check('连上之后仍然没有横向溢出', overflowConnected <= 2, String(overflowConnected));
  await shot(page, 'narrow-03-connected.png');

  // ---- 窄屏 + 两路并行：逐设备清单不能把这一列撑破（长设备名要能换行/折行）
  const narrowSecond = await page.evaluate(async (env) => {
    const state = await (await fetch('/api/state')).json();
    const observe = state.observe || {};
    const used = String((observe.device && observe.device.port) || observe.port || '').toUpperCase();
    // 卡片从 `/api/state` 的 sniff 块读（那是服务端上一轮嗅探的结论），不依赖 DOM 已经画了几张。
    const sniffed = (((state.sniff || {}).last) || {}).cards || [];
    const cards = sniffed
      .map((card) => ({ num: Number(card.scan_seq || card.num) || 0, port: String(card.port || '').trim() }))
      .filter((card) => card.port && card.port.toUpperCase() !== used && card.num > 0);
    if (cards.length === 0) return { ok: false, reason: '这次嗅探里没有第二个口', sniffed: sniffed.length };
    const response = await fetch('/api/observe/connect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device: { scan_seq: cards[0].num, port: cards[0].port } }),
    });
    const payload = await response.json().catch(() => ({}));
    return {
      ok: response.ok,
      status: response.status,
      port: cards[0].port,
      instanceId: String((payload.observe || {}).instance_id || ''),
      reason: String(payload.error || ''),
    };
  }, { port: process.env.PW_E2E_PORT || '', declared: process.env.PW_E2E_DECLARED_PORT || '' });
  let narrowList = { rows: 0, overflow: 0, wrapped: false };
  if (narrowSecond.ok && narrowSecond.instanceId) {
    try {
      await page.waitForFunction(
        () => {
          const host = document.getElementById('observeInstances');
          return host && !host.hidden && host.querySelectorAll('.observe-instance').length >= 2;
        },
        null, { timeout: 30000 },
      );
      narrowList = await page.evaluate(() => {
        const host = document.getElementById('observeInstances');
        const rows = Array.from(host.querySelectorAll('.observe-instance-row'));
        const tops = new Set(rows.map((row) => Math.round(row.getBoundingClientRect().top)));
        const box = host.getBoundingClientRect();
        return {
          rows: rows.length,
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          wrapped: tops.size >= 2,
          insideColumn: rows.every((row) => row.getBoundingClientRect().right <= box.right + 1),
        };
      });
    } catch (error) {
      narrowList = { rows: 0, overflow: 0, wrapped: false, insideColumn: false };
    }
    await shot(page, 'narrow-04-instances.png');
  }
  check(
    '窄屏两路并行时逐设备清单仍不溢出（长名字在列内）',
    Boolean(narrowSecond.instanceId)
      && narrowList.rows >= 2
      && narrowList.overflow <= 2
      && narrowList.insideColumn === true,
    JSON.stringify({ narrowSecond, narrowList }),
  );
  const narrowReleased = await page.evaluate(async (wanted) => {
    if (!wanted) return true;
    const response = await fetch('/api/observe/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instance_id: wanted, reason: '窄屏 E2E：收掉第二路' }),
    });
    return response.ok;
  }, narrowSecond.instanceId || '');
  check('窄屏收掉第二路（把串口留给收尾）', narrowReleased === true, String(narrowReleased));

  // ---- 窄屏 + 每设备容器（需求 §4「窄屏可操作」）：容器与小卡片都不许把页面撑宽
  const narrowStages = await page.evaluate(() => {
    const host = document.getElementById('deviceStages');
    const grid = document.getElementById('logGrid');
    const stages = host ? Array.from(host.querySelectorAll('.device-stage')) : [];
    return {
      visible: Boolean(host) && !host.hidden,
      stages: stages.length,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      gridInsideStage: Boolean(grid && grid.closest('.device-stage')),
      gridHidden: Boolean(grid) && grid.hidden === true,
      eachHasWindow: stages.every((row) => Boolean(row.querySelector('[id^="lines-raw--"]'))),
      cardsInside: stages.every((row) => row.getBoundingClientRect().right
        <= document.documentElement.clientWidth + 1),
    };
  });
  check(
    '[M3b] 窄屏下设备容器仍可操作（不撑宽页面，且每路都有自己的窗口）',
    narrowStages.overflow <= 2 && narrowStages.cardsInside === true
      && (narrowStages.visible
        ? (narrowStages.gridInsideStage === false && narrowStages.gridHidden === true
          && narrowStages.eachHasWindow === true)
        : true),
    JSON.stringify(narrowStages),
  );
  await shot(page, 'narrow-05-stages.png');

  check('窄屏下浏览器没有报错', problems.length === 0, problems.slice(0, 3).join(' | '));
  await context.close();
}

/** 找一个**真的能起来**的浏览器：自带 Chromium → Edge → Chrome → 环境变量指定的可执行文件。
 *
 * ⚠️ 为什么不直接 `chromium.launch()`：Playwright 与它自带的浏览器是**成对发布**的
 * （版本号要对上）。本机常见的情形是"装了 playwright 1.62，浏览器缓存里还是旧 revision"，
 * 那时 `launch()` 只会说 "Executable doesn't exist"。而 Edge/Chrome 几乎一定在（`channel` 走它）。
 * 证据里必须写出**实际用的是哪一个** —— "跑过浏览器 E2E" 与 "到底在哪个浏览器里跑过" 不是一件事。
 */
async function checkWheelBoundary(page, target, label, delta, expectNudge = true) {
  const expected = delta < 0 ? 'edge-nudge-up' : 'edge-nudge-down';
  await target.hover();
  const before = await target.evaluate((el, down) => {
    el.scrollTop = down ? el.scrollHeight : 0;
    const pane = el.closest('.log-pane');
    const nudges = [];
    const record = e => { if (e.animationName.startsWith('edge-nudge')) nudges.push(e.animationName); };
    pane.addEventListener('animationstart', record);
    window.readWheelProbe = () => {
      pane.removeEventListener('animationstart', record);
      return { pageY:scrollY, nudges };
    };
    return scrollY;
  }, delta > 0);
  await page.mouse.wheel(0, delta);
  await page.waitForTimeout(260); // 覆盖一次动画和触控板限频间隔
  const after = await page.evaluate(() => window.readWheelProbe());
  check(label + '滚动不带动页面，边界提示正确',
    before === after.pageY && after.nudges.join() === (expectNudge ? expected : ''),
    JSON.stringify({before,after}));
  await page.evaluate(y => window.scrollTo(0, y), before);
}

async function checkPaneWheels(page, grid) {
  const raw = grid.locator('[id^="lines-raw"]');
  await checkWheelBoundary(page, raw, '原始串口顶部', -240);
  await checkWheelBoundary(page, raw, '原始串口底部', 240);
  await page.emulateMedia({reducedMotion:'reduce'});
  await checkWheelBoundary(page, raw, '减少动态效果时', -240, false);
  await page.emulateMedia({reducedMotion:'no-preference'});
  // 仅撑高测试页滚动区，模拟长日志，避免为滚轮测试向设备追加写入。
  const spacer = await page.addStyleTag({content:'.log-pane[data-source="raw"] .log-lines::after {content:"";display:block;height:200vh}'});
  await raw.hover();
  const start = await raw.evaluate(el => { el.scrollTop = el.scrollHeight; return [scrollY,el.scrollTop]; });
  await page.mouse.wheel(0, -180);
  await page.waitForTimeout(150);
  const end = await raw.evaluate(el => [scrollY,el.scrollTop]);
  check('长日志可正常往上翻且页面原地不动', start[0] === end[0] && end[1] > 0 && end[1] < start[1],
    JSON.stringify({start,end}));
  await checkWheelBoundary(page, grid.locator('[data-source="raw"] .pane-head'),
    '正文在中间时窗头', -180, false);
  await spacer.evaluate(el => el.remove());
  if (await grid.getAttribute('id') === 'logGrid') return;
  for (const id of ['stage','decoded']) {
    const pane = grid.locator('.log-pane[data-source="' + id + '"]');
    await checkWheelBoundary(page, pane.locator('.pane-head'), id + ' 窗头', -240);
    if (await pane.getAttribute('data-collapsed') === '1') await pane.locator('.pane-title').click();
    const hint = pane.locator('.pane-empty');
    await hint.waitFor({timeout:3000});
    await checkWheelBoundary(page, hint, id + ' 空窗', 240);
  }
}

async function checkReading(page, grid, { joint = false } = {}) {
  const measure = () => grid.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return [document.getElementById('logWorkspace').getBoundingClientRect().top,
      innerHeight - rect.bottom, rect.height].map(Math.round);
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  const before = await measure();
  await page.click('#alignWorkspace');
  const aligned = await measure();
  await page.click('#alignWorkspace');
  await page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
  const again = await measure();
  check('阅读位实际扩大日志区，重复点击和刷新保持对齐',
    Math.abs(aligned[0]) <= 2 && Math.abs(aligned[1] - 4) <= 2 && aligned[2] > before[2]
    && aligned.every((n,i) => Math.abs(n-again[i]) <= 1), JSON.stringify({before,aligned,again}));
  if (joint) {
    const heights = await page.locator('#jointDetail .log-grid').evaluateAll(grids =>
      grids.map(el => Math.round(el.getBoundingClientRect().height)));
    check('联合阅读位将同排各路一起扩展', heights.length === 2 && heights.every(h => h === aligned[2]), heights);
  } else {
    await checkPaneWheels(page, grid);
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
  check('读完滚回连接区后轮询不抢位置', await page.evaluate(() => scrollY === 0));
}

async function checkTimestamp(pane, marker) {
  const row = pane.locator('.log-line').filter({hasText:marker}).first();
  await row.waitFor({timeout:5000});
  const inspect = () => row.evaluate(el => [el.dataset.time, getComputedStyle(el, '::before').content]);
  const menu = pane.locator('[id^="menu-raw"]');
  const toggle = pane.locator('button:text-is("时间戳")');
  check('窗头可直接打开阅读选项', await menu.isVisible());
  await menu.click();
  const on = await inspect();
  await toggle.click();
  const off = await inspect();
  await toggle.click();
  const restored = await inspect();
  await menu.click();
  check('时间戳实际显示、隐藏、恢复该行的毫秒时间', /^\d\d:\d\d:\d\d\.\d{3}/.test(on[0])
    && on[1].includes(on[0].trim()) && off[1] === 'none' && restored[1] === on[1],
    JSON.stringify({on,off,restored}));
  await pane.locator('[id^="terminal-raw"]').click();
  const term = pane.locator('.term-row').filter({hasText:marker}).first();
  await term.waitFor({timeout:5000});
  await menu.click();
  await toggle.click();
  const hidden = await term.evaluate(el => getComputedStyle(el, '::before').content);
  await toggle.click();
  const time = await term.evaluate(el => getComputedStyle(el, '::before').content);
  check('终端也按开关显示回放行的时间', hidden === 'none' && on[0] && time.includes(on[0].trim()),
    JSON.stringify({hidden,time}));
  await menu.click();
  await checkWheelBoundary(pane.page(), pane.locator('.term-lines'), '终端顶部', -240);
  await pane.locator('[id^="terminal-raw"]').click();
}

// 使用页面的真实模型验证裁剪，无需向设备发送长日志。
function readingEvidence() {
  const model = globalThis.PWModelTerminal;
  const term = model.createTermState();
  const encoder = new TextEncoder();
  for (let n = 1; n <= model.TERM_MAX_ROWS + 2; n++) {
    term.nextLn = n;
    term.nextTs = 'time-' + n;
    model.termApplyBytes(term, encoder.encode('row-' + n + '\n'));
  }
  const raw = globalThis.PWModelLogStore.createSourceState('raw');
  const store = {sources:{raw}};
  globalThis.PWModelLogSource.appendMany(store, 'raw', [
    {text:'first', ts:'t42', lineNo:42}, {text:'second', ts:'t43', lineNo:43},
  ]);
  const labels = globalThis.PWModelObserve.instanceList({instances:[
    {holding:true, instance_id:'a', label:'Board (debug + serial)', port:'port-A'},
    {holding:true, instance_id:'b', label:'Board (debug + serial)', port:'port-B'},
    {holding:true, instance_id:'c', label:'Board'},
  ]}).map(row => row.label);
  return {
    trim:term.rows.length === term.times.length && term.rows.length === term.lns.length
      && term.rows[0].join('') === 'row-4' && term.times[0] === 'time-4' && term.lns[0] === 4,
    offset:raw.baseIndex === 41 && raw.times.get(41) === 't42' && raw.times.get(42) === 't43',
    labels,
  };
}

async function checkQuickFirstUse(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(6000);
  const dialog = page.locator('#quickManager');
  const action = key => dialog.locator('[data-q="' + key + '"]');
  const pick = dialog.getByLabel('编辑命令集');
  const name = dialog.getByLabel('命令集名称');
  const button = dialog.getByLabel('按钮名称');
  const content = dialog.getByLabel('命令内容');
  const writes = [];
  page.on('request', request => {
    if (request.method() === 'POST') writes.push(request.url());
  });
  try {
    await page.goto(url);
    await page.click('.mode-btn[data-mode="live"]');
    await page.click('#cmdQuickOpen');
    await action('new').click();
    await action('new').click();
    await name.fill('debug1');
    await action('add').click();
    await action('add').click();
    check('首次新建及重复点击复用空白项', await pick.locator('option').count() === 1
      && await button.count() === 1);
    await button.fill('stat');
    await content.fill('STAT?');
    await dialog.locator('#quickHeading').dblclick();
    check('双击快捷命令标题不形成选区', await page.evaluate(() => !getSelection().toString()));
    await page.keyboard.press('Control+a');
    const selection = await page.evaluate(() => getSelection().toString());
    check('弹窗全选排除操作文字，保留字节预览',
      !/快捷命令|各路共用命令库|新建命令集|保存/.test(selection) && selection.includes('53 54 41 54 3F'), selection);
    for (const field of [name, button, content]) {
      await field.press('Control+a');
      check('输入框仍可独立全选 ' + await field.inputValue(),
        await field.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length));
    }
    await action('save').click();
    await dialog.waitFor({state:'hidden'});
    await page.reload();
    await page.click('#cmdQuickOpen');
    await page.click('#cmdDock-quick-manage');
    check('刷新后只保留已填写的一套一条', await pick.locator('option').count() === 1
      && await name.inputValue() === 'debug1' && await button.inputValue() === 'stat'
      && await content.inputValue() === 'STAT?' && await dialog.locator('output').textContent() === '7 B · 53 54 41 54 3F + 0D 0A');
    await action('new').click();
    await name.fill('未填完');
    await button.fill('待补正文');
    await pick.selectOption({label:'debug1'});
    await action('save').click();
    await dialog.getByText(/未保存/).waitFor();
    check('整库拒绝时定位问题集并保留草稿', await name.inputValue() === '未填完'
      && await button.inputValue() === '待补正文' && await content.inputValue() === '');
    await action('cancel').click();
    await page.click('#cmdDock-quick-manage');
    check('保存失败不改原库，编辑全程无发送', await pick.locator('option').count() === 1
      && await name.inputValue() === 'debug1' && writes.length === 0, writes);
  } finally { await page.close(); }
}

async function checkRowBytes(browser) {
  const page = await browser.newPage({viewport:{width:1600,height:900}});
  page.setDefaultTimeout(6000);
  const sid = '20260101-120500-live-fake';
  const raw = page.locator('#lines-raw');
  const rows = raw.locator('.log-line');
  const detail = raw.locator('.byte-detail');
  const reads = [];
  page.on('request', r => {
    if (r.url().includes('/sessions/' + sid + '/evidence/')) reads.push(r);
  });
  try {
    await page.goto(url);
    await page.click('.mode-btn[data-mode="offline"]');
    await page.selectOption('#sessionPick', sid);
    await page.click('#sessionLoad');
    await page.locator('#offlineState').filter({hasText:sid}).waitFor();
    await rows.nth(3).waitFor();
    const row = rows.nth(2);
    await raw.evaluate(el => el.scrollTop = 0);
    const pos = () => rows.evaluateAll(nodes => nodes.slice(0,5).map(n=>n.getBoundingClientRect().top));
    const before = await pos(), text = await row.textContent(), count = reads.length;
    await row.hover();
    await row.locator('.byte-eye').waitFor();
    check('悬停不读取证据或挪动日志', reads.length === count && String(before) === String(await pos()));
    await row.locator('.byte-eye').click();
    await detail.locator('code').first().waitFor();
    const after = await pos(), box = await detail.boundingBox();
    const hex = (await detail.locator('code').allTextContents()).join(' ');
    check('按行核对实际字节，原文保留', hex.startsWith('62 6F 6F 74 20')
      && hex.endsWith('0A') && text === await row.textContent(), hex);
    check('中间行展开后，后文顺排且不遮挡', before[2] === after[2]
      && after[3] >= box.y + box.height - 1 && after[3] > before[3]
      && after[4]-after[3] === before[4]-before[3], JSON.stringify({before,after,box}));
    const other = rows.nth(3);
    const toggle = async target => {
      await target.hover({position:{x:4,y:5}});
      await target.locator('.byte-eye').click();
    };
    await toggle(other);
    await other.locator('.byte-detail code').first().waitFor();
    check('相邻行同时展开，原始字节各自独立', await detail.count() === 2
      && (await row.locator('.byte-detail code').allTextContents()).join(' ') === hex
      && (await other.locator('.byte-detail code').allTextContents()).join(' ') !== hex);
    await toggle(row);
    check('眼睛只收起本行', !await row.locator('.byte-detail').count() && await detail.count() === 1);
    await toggle(row);
    await row.locator('.byte-detail code').first().waitFor();
    await other.getByRole('button',{name:'收起字节'}).click();
    check('关闭按钮不影响其他行', await row.locator('.byte-detail').count() === 1 && await detail.count() === 1);
    await toggle(other);
    await other.locator('.byte-detail code').first().waitFor();
    await page.keyboard.press('Escape');
    check('收起恢复阅读位置', !await detail.count() && String(before) === String(await pos()));

    // 无换行的长行。首个按行响应超过上限，客户端须改用受限字节区间。
    const pages = [];
    await page.route('**/sessions/' + sid + '/evidence/raw.bin', route => {
      const range = route.request().headers().range;
      const data = Buffer.concat([Buffer.alloc(4096, 65), Buffer.from([0,8,255,10])]);
      const start = range === 'bytes=4096-4099' ? 4096 : 0;
      const end = range === 'bytes=0-4095' ? 4096 : data.length;
      if (range) pages.push(range);
      return route.fulfill({status:206, body:data.subarray(start,end),
        headers:{'Content-Range':'bytes ' + start + '-' + (end-1) + '/' + data.length}});
    });
    await row.hover();
    await row.locator('.byte-eye').click();
    await detail.getByText('下一页').click();
    await detail.getByText('上一页').waitFor();
    check('超长行按页读取，控制字节不解释为终端操作',
      String(pages) === 'bytes=0-4095,bytes=4096-4099'
      && (await detail.locator('code').allTextContents()).join(' ') === '00 08 FF 0A'
      && await detail.locator('samp').innerText() === '····', JSON.stringify(pages));
    await detail.getByRole('button',{name:'收起字节'}).click();
    check('详情关闭按钮原位收回', !await detail.count() && String(before) === String(await pos()));
  } finally { await page.close(); }
}

async function checkCommandDensity(page, pane) {
  const input = pane.locator('.cmd-input');
  const mode = pane.locator('[id^="observeCmdMode"]');
  const measure = () => pane.locator('.cmd-dock').evaluate(dock => {
    const box = selector => dock.querySelector(selector).getBoundingClientRect();
    const frame = dock.getBoundingClientRect(), send = box('.cmd-line .primary');
    const edit = box('.cmd-input'), quick = box('.quick-strip button');
    return {
      width: frame.width, height: frame.height, input: edit.width,
      sameRow: quick.bottom > edit.top && quick.top < edit.bottom,
      x: send.left - frame.left, y: send.top - frame.top,
      overflow: dock.scrollWidth - dock.clientWidth,
    };
  });
  for (const width of [1920, 1280, 390]) {
    await page.setViewportSize({width, height:850});
    const initial = await measure();
    await input.fill('55 AA '.repeat(60));
    await mode.selectOption('hex');
    const preview = await measure();
    check('命令栏适应本路宽度 ' + width,
      (width === 1920 ? initial.sameRow && initial.height <= 50 && initial.input >= 300
        : !initial.sameRow && initial.height <= (width === 1280 ? 85 : 180))
      && initial.overflow <= 1, JSON.stringify(initial));
    const hint = pane.locator('.cmd-hint');
    check('有效 HEX 不显示重复预览或挤窄输入框 ' + width,
      !await hint.isVisible() && !await hint.textContent() && preview.input === initial.input);
    await input.fill('AA G');
    check('非法 HEX 仍显示错误 ' + width, await hint.isVisible()
      && await hint.getAttribute('data-kind') === 'fail');
    await input.fill('AA 01');
    check('修正 HEX 后提示消失 ' + width, !await hint.isVisible());
    check('长 HEX 输入不移动发送按钮 ' + width,
      preview.height === initial.height && preview.x === initial.x && preview.y === initial.y
      && preview.input >= 90 && preview.overflow <= 1,
      JSON.stringify({initial, preview}));
    await mode.selectOption('text');
    await input.fill('');
  }
  await page.setViewportSize({width:1280,height:850});
}

async function checkQuickCommands(browser) {
  const ctx = await browser.newContext({viewport:{width:1280,height:850}});
  const page = await ctx.newPage();
  page.setDefaultTimeout(18000);
  page.on('pageerror', e => console.log('快捷脚本异常', e.message));
  const stage = i => page.locator('#deviceStages .device-stage').nth(i);
  const buttons = i => stage(i).locator('.quick-strip button');
  const dialog = page.locator('#quickManager');
  const action = key => dialog.locator('[data-q="' + key + '"]');
  const requests = [], replies = [];
  try {
    await page.goto(url);
    const state = async () => (await (await page.request.get(url + 'api/state')).json()).observe;
    for (const row of (await state()).instances.filter(r => r.holding)) {
      await page.request.post(url + 'api/observe/disconnect', {data:{instance_id:row.instance_id}});
    }
    await page.click('.mode-btn[data-mode="live"]');
    await page.click('#sniffBtn');
    const boxes = page.locator('#sniffCards .sniff-card:not(.pending) input:enabled');
    await boxes.nth(1).waitFor();
    await boxes.nth(0).check();
    await boxes.nth(1).check();
    await page.click('#observeConnect');
    await stage(1).locator('.quick-open').waitFor();
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/observe/send', async route => {
      const body = route.request().postDataJSON();
      requests.push(body);
      if (requests.length === 1) await gate;
      const response = await route.fetch();
      const reply = await response.json();
      replies.push(reply.sent?.bytes_hex || reply.error);
      await route.fulfill({response});
    });
    await stage(0).locator('.quick-open').click();
    await dialog.getByLabel('命令集名称').fill('调试');
    await dialog.getByLabel('按钮名称').fill('查询');
    await dialog.getByLabel('命令内容').fill('测');
    await action('add').click();
    await dialog.getByLabel('按钮名称').last().fill('读帧');
    await dialog.getByLabel('命令格式').last().selectOption('hex');
    await dialog.getByLabel('命令内容').last().fill('55 AA 00');
    check('快捷预览区分正文和追加行尾', (await dialog.locator('output').first().textContent()).includes('E6 B5 8B + 0D 0A'));
    await shot(page, 'quick-editor.png');
    await action('save').click();
    await buttons(0).nth(1).waitFor();
    await stage(1).locator('.quick-open').click();
    await stage(1).getByText('管理', {exact:true}).click();
    await action('new').click();
    await dialog.getByLabel('命令集名称').fill('采样');
    await dialog.getByLabel('按钮名称').fill('查询');
    await dialog.getByLabel('命令内容').fill('B');
    await dialog.getByLabel('命令行尾').selectOption('lf');
    await action('save').click();
    await buttons(1).first().waitFor();
    await checkCommandDensity(page, stage(0));
    check('编辑与选择快捷命令零发送', requests.length === 0);
    const input = stage(0).locator('.cmd-input');
    await input.fill('草稿');
    await buttons(0).first().click();
    await buttons(0).nth(1).click();
    await buttons(0).first().click();
    const done = page.waitForResponse('**/api/observe/send');
    await buttons(1).first().click();
    await done;
    check('另一路不等首路，在途连点没有抢跑', requests.length === 2
      && requests[0].instance_id !== requests[1].instance_id && replies[0] === '42 0A', replies);
    release();
    for (let i = 0; replies.length < 4 && i < 80; i++) await page.waitForTimeout(50);
    check('同路连点逐条有序、重复项保留、草稿不变',
      replies.join('|') === '42 0A|E6 B5 8B 0D 0A|55 AA 00|E6 B5 8B 0D 0A' &&
      requests[0].session_id === requests[2].session_id && await input.inputValue() === '草稿', replies);
    await shot(page, 'quick-multiple.png');
    await page.reload();
    await buttons(0).nth(1).waitFor();
    await buttons(1).first().waitFor();
    check('刷新按通信口恢复两套选择，不补发', await buttons(1).count() === 1 && requests.length === 4);
    await stage(0).getByText('管理', {exact:true}).click();
    const downloading = page.waitForEvent('download');
    await action('all').click();
    const download = await downloading;
    const json = JSON.parse(fs.readFileSync(await download.path(), 'utf8'));
    check('JSON 导出只有命令与顺序', json.sets.length === 2 && json.sets[0].commands[1].line_ending === 'none'
      && !JSON.stringify(json).includes(requests[0].session_id));
    const upload = obj => dialog.locator('input[type=file]').setInputFiles({
      name:'commands.json', mimeType:'application/json', buffer:Buffer.from(JSON.stringify(obj))});
    const snapshot = () => page.evaluate(() => localStorage.getItem('ba.quick.v1'));
    const baseline = await snapshot();
    const bad = structuredClone(json);
    bad.sets[0].commands[1].content = 'F';
    bad.sets[1].commands[0].line_ending = 'bad';
    await upload(bad);
    await dialog.getByText(/未导入/).waitFor();
    check('整份拒绝，列出两处错误', (await dialog.locator('.quick-error').textContent()).includes('第 2 套')
      && await snapshot() === baseline);
    await upload(json);
    await dialog.getByText('确认导入').waitFor();
    await action('save').click();
    await dialog.getByText(/名称重复/).waitFor();
    check('同名拒绝默认覆盖', await snapshot() === baseline);
    await dialog.getByLabel('导入集名').first().fill('另存');
    await dialog.locator('[type=checkbox]').last().check();
    await action('save').click();
    await dialog.waitFor({state:'hidden'});
    check('改名与显式替换一次提交，导入无发送', JSON.parse(await snapshot()).library.sets.length === 3 && requests.length === 4);
    await stage(0).getByText('管理', {exact:true}).click();
    const stored = await snapshot();
    await dialog.getByLabel('命令集名称').fill('保留草稿');
    await page.evaluate(() => {
      Storage.prototype.setItem = () => { throw new DOMException('空间不足', 'QuotaExceededError'); };
    });
    await action('save').click();
    await dialog.getByText(/空间不足/).waitFor();
    check('本地存储失败保留原库和草稿', await snapshot() === stored
      && await dialog.getByLabel('命令集名称').inputValue() === '保留草稿');
    await action('cancel').click();
    await page.reload();
    await buttons(0).nth(1).waitFor();

    // 延迟第一条到达服务端，在同一个会话里重开串口。第二条绝不能落进新连接。
    const stale = requests[0];
    let releaseOld, started;
    const held = new Promise(resolve => { releaseOld = resolve; });
    const first = new Promise(resolve => { started = resolve; });
    await page.route('**/api/observe/send', async route => {
      started();
      await held;
      await route.fallback();
    }, {times:1});
    await buttons(0).first().click();
    await first;
    await buttons(0).nth(1).click();
    const reopened = await page.request.post(url + 'api/observe/reconnect',
      {data:{instance_id:stale.instance_id}});
    check('模拟同口重连成功', reopened.status() === 202);
    const rejected = page.waitForResponse('**/api/observe/send');
    releaseOld();
    check('旧请求被写锁拒绝', (await rejected).status() === 409);
    await page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
    await buttons(0).nth(1).waitFor();
    check('同口重连保留选择，没有补发', requests.length === 5 &&
      (await stage(0).locator('.quick-bar select').evaluate(el => el.selectedOptions[0].text)) === '调试');
    await page.setViewportSize({width:390,height:850});
    await shot(page, 'quick-narrow.png');
    check('快捷栏窄屏不撑宽页面', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2));
    const late = await buttons(0).first().elementHandle();
    check('窄屏并排仍有可点的快捷按钮', await stage(0).locator('.quick-strip').evaluate(
      strip => strip.clientWidth >= strip.firstElementChild.offsetWidth));
    await page.click('.mode-btn[data-mode="offline"]');
    await late.evaluate(btn => btn.click());
    await page.waitForTimeout(100);
    check('跨模式点击零发送', requests.length === 5);
  } catch (err) {
    await shot(page, 'quick-error.png');
    console.log('快捷命令失败', await dialog.innerText().catch(() => ''), replies);
    throw err;
  } finally { await ctx.close(); }
}

async function checkIndependentDevices(browser) {
  const ctx = await browser.newContext();
  try {
    const a = await ctx.newPage();
    // 前面窄屏用例可以留下实时会话。这时首页按契约不会自动加载历史 run。
    await a.goto(url + '#run=20260101-120000-demo-demo');
    // 参考链没有演示项目的指标解析器，历史文件存在也不能跨项目重算。
    await waitForText(a, 'lines-raw', 'demo run finished', 5000);
    const evidence = await a.evaluate(readingEvidence);
    check('终端裁剪同步保留时间和行号', evidence.trim);
    check('分路回填按证据起始行保存时间', evidence.offset);
    check('同型号设备按口区分，缺口时保留配置名', evidence.labels.join('|') === 'port-A|port-B|Board');
    const note = await a.innerText('#metricsNote');
    check('演示 run 装载成功并说明指标不可重算', /无法重算/.test(note)
      && !await a.isVisible('#runMessage'), note + await a.innerText('#runMessage'));
    await a.evaluate(async () => {
      const state = await (await fetch('/api/state')).json();
      for (const row of state.observe.instances.filter(r => r.holding))
        await fetch('/api/observe/disconnect', {method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({instance_id:row.instance_id})});
    });
    await a.click('.mode-btn[data-mode="live"]');
    await a.click('#sniffBtn');
    const boxes = a.locator('#sniffCards input:enabled');
    await boxes.nth(1).waitFor();
    await boxes.nth(0).check();
    await boxes.nth(1).check();
    const ports = await a.locator('#serialDevice option').evaluateAll(opts => opts.map(o => o.value));
    const prompt = await a.getAttribute('#observeConnect', 'title');
    check('批量连接前能核对两个目标', ports.length === 2 && ports.every(p => prompt.includes(p)), prompt);
    check('实时观察不残留自动验证摘要与错误', !await a.isVisible('#runPreview') && !await a.isVisible('#runMessage'));
    for (const [i, baud] of ['9600','115200'].entries()) {
      await a.selectOption('#serialDevice', ports[i]);
      await a.selectOption('#serialBaud', baud);
    }
    const workspaceTop = () => a.locator('#logWorkspace').evaluate(el => Math.round(el.getBoundingClientRect().top + scrollY));
    const beforeConnect = await workspaceTop();
    await a.click('#observeConnect');
    await a.locator('#observeInstances .observe-instance').nth(1).waitFor();
    await a.locator('#deviceStages .device-stage').nth(1).waitFor();
    check('多路连接不移动工作台', beforeConnect === await workspaceTop());
    const commands = await a.locator('#deviceStages [id^="observeCmdInput"]').evaluateAll(
      els => els.map(el => [el.getBoundingClientRect().bottom + scrollY, innerHeight, el.offsetHeight]));
    check('桌面并排命令框首屏可见', commands.length === 2
      && commands.every(([bottom,h,size]) => size && bottom <= h), JSON.stringify(commands));
    await shot(a, 'live-multiple.png');
    const finds = a.locator('#deviceStages [id^="find-raw"]:visible');
    check('并排筛选默认收起，选项留在窗头', await finds.count() === 0
      && await a.locator('#deviceStages [id^="menu-raw"]:visible').count() === 2);
    const menu = a.locator('#deviceStages [id^="menu-raw"]:visible').first();
    const menuGap = async () => {
      await menu.click();
      const gap = await menu.evaluate(btn => {
        const panel = btn.closest('.log-pane').querySelector('.pane-menu');
        // 双击菜单留白不能触发标题行的折叠手势。
        panel.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        return panel.offsetHeight ? panel.getBoundingClientRect().top - btn.getBoundingClientRect().bottom : null;
      });
      await menu.click();
      return gap;
    };
    const foldedGap = await menuGap();
    await a.click('#foldAll');
    check('一次展开所有设备筛选', await finds.count() === 2);
    const expandedGap = await menuGap();
    check('并排选项紧贴按钮，展开筛选不下移', [foldedGap, expandedGap].every(gap =>
      gap !== null && gap >= 0 && gap <= 16) && Math.abs(foldedGap - expandedGap) <= 1,
      JSON.stringify({ foldedGap, expandedGap }));
    await a.click('#foldAll');
    check('一次收起所有设备筛选', await finds.count() === 0);
    await a.locator('#deviceStages [id^="fold-raw"]').first().click();
    check('单独展开一路时总开关同步', await finds.count() === 1 && await a.innerText('#foldAll') === '收起筛选行');
    await a.click('#foldAll');
    check('总开关能收起单独展开的一路', await finds.count() === 0);
    await checkReading(a, a.locator('#deviceStages .log-grid').first());
    const state = await (await ctx.request.get(url + 'api/state')).json();
    const rows = state.observe.instances.filter(r => r.holding);
    check('服务器确认两路持有', rows.length === 2);
    for (const row of rows) {
      const stage = a.locator('#deviceStages [data-instance-id="' + row.instance_id + '"] .device-stage-head');
      const stop = a.locator('.observe-instance-stop[data-instance-id="' + row.instance_id + '"]');
      check('分栏和断开操作指向同一端口 ' + row.port,
        await stage.innerText() === row.port + ' · ' + row.state_label
        && await stop.getAttribute('aria-label') === '断开 ' + row.port);
    }
    for (const [i, port] of ports.entries()) {
      const row = rows.find(r => r.port === port);
      const res = await ctx.request.get(url + 'api/state', {headers:{'X-Observe-Instance':row.instance_id}});
      const obs = (await res.json()).observe;
      check('每路串口使用其所选参数 '+port, Number(obs.serial.effective.baud) === [9600,115200][i]);
    }
    const b = await ctx.newPage();
    await b.goto(url);
    await b.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
    check('新页面保留实时观察且不把未勾选和历史隔离当作告警',
      await b.isVisible('#liveStatus') && !await b.isVisible('#identSwitch')
      && !await b.isVisible('#observeMessage'));
    await b.click('.mode-btn[data-mode="live"]');
    const tab = (page,id) => page.locator('#observeInstances .observe-instance[data-instance-id="'+id+'"]');
    await tab(a,rows[0].instance_id).click();
    await tab(b,rows[1].instance_id).click();
    await Promise.all([a,b].map(page => page.waitForResponse(r=>new URL(r.url()).pathname==='/api/state')));
    check('两个页面独立保持当前设备', await tab(a,rows[0].instance_id).getAttribute('aria-selected') === 'true'
      && await tab(b,rows[1].instance_id).getAttribute('aria-selected') === 'true');
    await checkModeIsolation(a, b, rows);
  } finally { await ctx.close(); }
}

async function checkModeIsolation(a, b, rows) {
  const mode = name => a.click('.mode-btn[data-mode="' + name + '"]');
  const poll = page => page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
  const pane = (page, i) => page.locator('#deviceStages [data-instance-id="' + rows[i].instance_id + '"]');
  // 首路请求仍在途时在另一路敲键。只延迟转发，最终两批都由真实服务处理。
  const raw = i => pane(a, i).locator('[id^="lines-raw--"]');
  const keyUrl = '**/api/observe/keys';
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await a.route(keyUrl, async route => { await gate; await route.continue(); }, {times:1});
  const first = a.waitForRequest(keyUrl, {timeout:5000});
  const second = a.waitForRequest(r => r.url().endsWith('/api/observe/keys')
    && r.postDataJSON().keys.some(k => k.key === 'y'), {timeout:8000});
  try {
    await raw(0).click();
    await a.keyboard.press('x');
    await first;
    await raw(1).click();
    await a.keyboard.press('y');
  } finally { release(); }
  const secondBody = (await second).postDataJSON();
  check('首路按键在途时次路按键仍送往次路', secondBody.instance_id === rows[1].instance_id,
    JSON.stringify(secondBody));
  check('按键请求绑定次路实时会话', secondBody.view_mode === 'live' && secondBody.session_id === rows[1].session_id);
  const drafts = rows.map((_, i) => pane(a, i).locator('textarea[id^="observeCmdInput"]'));
  for (const [i, box] of drafts.entries()) await box.fill('draft-' + i);
  const writes = [];
  a.on('request', r => { if (/\/api\/observe\/(send|keys)$/.test(r.url())) writes.push(r.url()); });
  const refreshed = a.waitForResponse(r => new URL(r.url()).pathname === '/api/observe/sessions');
  await mode('offline');
  await refreshed;
  const history = '20260101-120500-live-fake';
  // 切屏后清单会从服务器更新，等两条刚创建的会话可见再选择。
  for (const row of rows) {
    await a.locator('#sessionPick option[value="' + row.session_id + '"]').waitFor({state:'attached'});
  }
  const option = a.locator('#sessionPick option[value="' + history + '"]');
  await option.waitFor({state:'attached'});
  check('旧会话缺行数不能当成未解码或未结束', !/没有解码|还没结束/.test(await option.textContent()));
  await a.selectOption('#sessionPick', history);
  await a.click('#sessionLoad');
  await a.locator('#offlineState').filter({hasText:history}).waitFor({timeout:5000});
  const markers = ['first-during-review', 'live-during-review'];
  // 用已有的模拟回显覆盖终端实时接收。另一路保持行视图，随后再回放。
  await pane(b, 0).locator('[id^="terminal-raw"]').click();
  for (const [i, marker] of markers.entries()) {
    const other = pane(b, i).locator('textarea[id^="observeCmdInput"]');
    await other.fill(marker);
    await other.press('Enter');
    await pane(b, i).locator(i === 0 ? '.term-row' : '.log-line')
      .filter({hasText:new RegExp('echo.*' + marker)}).first().waitFor({timeout:5000});
  }
  const echo = pane(b, 0).locator('.term-row').filter({hasText:markers[0]}).first();
  check('终端新回显有时间且未串到另一路',
    await echo.evaluate(el => /\d\d:\d\d:\d\d\.\d{3}/.test(getComputedStyle(el, '::before').content))
    && !await pane(b, 1).locator('.log-line').filter({hasText:markers[0]}).count());
  for (const i of [0,1]) {
    const line = i === 0 ? echo : pane(b,i).locator('.log-line').filter({hasText:markers[i]}).first();
    await line.hover();
    await line.locator('.byte-eye').click();
    const panel = line.locator('.byte-detail');
    await panel.locator('header').waitFor();
    await panel.locator('code').first().waitFor({timeout:3000}).catch(() => {});
    const ascii = (await panel.locator('samp').allTextContents()).join('');
    check('原始字节按本路回显定位 ' + i, ascii.includes(markers[i]) && !ascii.includes(markers[1-i]),
      JSON.stringify([ascii,await panel.locator('header').allTextContents()]));
    await b.keyboard.press('Escape');
  }
  await pane(b, 0).locator('[id^="terminal-raw"]').click();
  await checkTimestamp(pane(b, 1).locator('[id^="pane-raw"]'), markers[1]);
  await poll(a);
  check('离线只显示历史正文与对应下载', await a.isVisible('#logGrid')
    && !await a.isVisible('#deviceStages') && (await a.innerText('#lines-raw')).includes('demo run finished')
    && (await a.getAttribute('#download-raw', 'href')).includes(history));
  check('离线不能操作实时命令框', !await a.locator('#deviceStages textarea:enabled:visible').count());
  // 即使旧输入框收到了延迟的按键事件，也不能向后台设备发送。
  await drafts[0].dispatchEvent('keydown', {key:'Enter', bubbles:true});
  await poll(a);
  check('离线延迟回车零请求', writes.length === 0, writes);
  const joints = (await (await a.request.get(url + 'api/observe/joints')).json()).joints;
  const newest = joints.at(-1);
  check('联合清单默认选最新并按北京时间展示', await a.inputValue('#jointPick') === newest.joint_id
    && (await a.innerText('#jointPick option:checked')).includes(
      new Date(Date.parse(newest.opened_utc) + 8*3600000).toISOString().slice(5,16).replace('T',' ')));
  const grouped = a.locator('#runsBody tr[data-history-action="joint"]').first();
  check('离线历史按账本归组，最新一组只列一次', await grouped.getAttribute('data-history-id') === newest.joint_id
    && await a.locator('#runsBody tr[data-history-id="' + newest.joint_id + '"]').count() === 1
    && !await a.locator('#runsBody tr[data-history-id="' + rows[0].session_id + '"]').count());
  // 固定两路接收时刻，让第一路在第二路覆盖范围内，再模拟相隔一天的旧记录。
  const ioRoute = '**/api/observe/sessions/*/evidence/io_events.jsonl*';
  let outside = false;
  await a.route(ioRoute, async route => {
    const response = await route.fetch();
    const first = route.request().url().includes(rows[0].session_id);
    const body = (await response.text()).replace(/("host_time"\s*:\s*")[^"]+"/g, (_, prefix) => {
      const stamp = !first && outside ? '2026-01-01T01:00:00.000Z' : '2026-01-02T01:00:00.000Z';
      return prefix + stamp + '"';
    });
    await route.fulfill({response, body});
  });
  await grouped.click();
  const joint = a.locator('#jointDetail');
  await joint.locator('.joint-member .log-line').first().waitFor();
  await checkReading(a, joint.locator('.log-grid').first(), {joint:true});
  for (const [i, row] of rows.entries()) {
    const member = joint.locator('.joint-member').filter({
      has: a.locator('.joint-member-download[href*="' + row.session_id + '"]'),
    });
    const body = member.locator('[id^="lines-raw"]');
    const text = await body.innerText();
    check('并排回看独立正文、时间与下载 ' + i, text.includes(markers[i]) && !text.includes(markers[1-i])
      && (await member.locator('[id^="download-raw"]').getAttribute('href')).includes(row.session_id)
      && await body.locator('.log-line[data-time]').count() > 0);
  }
  await joint.locator('.joint-align').first().click();
  check('联合回看支持按主机时间定位且无命令输入', (await joint.innerText()).includes('已定位 1 路')
    && !await a.isVisible('#logGrid') && !await joint.locator('.cmd-dock, .pane-capture').count()
    && writes.length === 0);
  outside = true;
  await grouped.click();
  await joint.locator('.joint-position').filter({hasText:'已定位'}).waitFor({state:'hidden'});
  await joint.locator('.joint-align').first().click();
  check('超出另一条日志时间范围时不能声称已定位', (await joint.innerText()).includes('1 路超出时间范围，位置未变'));
  await a.unroute(ioRoute);
  await joint.getByText('单路查看', {exact:true}).first().click();
  await a.locator('#logGrid').waitFor();
  check('返回单路后阅读位仍在工具栏', await a.isVisible('.ws-head #alignWorkspace'));
  await a.selectOption('#sessionPick', history);
  await a.locator('#offlineState').filter({hasText:history}).waitFor();
  check('改选单路直接装载，旧联合正文已释放', !await joint.locator('.joint-member').count()
    && (await a.innerText('#lines-raw')).includes('demo run finished'));
  const jointPath = '**/api/observe/joints/' + newest.joint_id;
  let resolveJoint;
  const waiting = new Promise(resolve => { resolveJoint = resolve; });
  await a.route(jointPath, async route => { await waiting; await route.continue(); });
  const started = a.waitForRequest(jointPath);
  await a.click('#jointLoad');
  await started;
  await a.click('#sessionLoad');
  const finished = a.waitForResponse(jointPath);
  resolveJoint();
  await finished;
  await a.unroute(jointPath);
  await poll(a);
  check('迟到的联合结果不覆盖后选单路', !await joint.isVisible()
    && (await a.innerText('#offlineState')).includes(history));
  const missingPath = '**/api/observe/sessions/' + rows[0].session_id + '?content=none';
  await a.route(missingPath, route => route.fulfill({status:404, json:{error:'成员文件缺失'}}));
  await a.click('#jointLoad');
  await joint.locator('.joint-member').first().waitFor();
  check('单路证据缺失时仍显示其他路并说明失败', (await joint.innerText()).includes('读取失败')
    && (await joint.innerText()).includes(markers[1]) && await joint.locator('.device-stage-body').count() === 1);
  await a.unroute(missingPath);
  await mode('auto');
  await poll(a);
  check('自动验证不混入设备容器', await a.isVisible('#logGrid') && !await a.isVisible('#deviceStages'));
  await mode('live');
  await poll(a);
  check('回到实时保留独立草稿与后台回显', await drafts[0].inputValue() === 'draft-0'
    && await drafts[1].inputValue() === 'draft-1' && (await pane(a, 1).innerText()).includes('live-during-review'));
  await checkTimestamp(pane(a, 0).locator('[id^="pane-raw"]'), markers[0]);
  for (const remaining of [1, 0]) {
    const [response] = await Promise.all([a.waitForResponse(r => r.url().endsWith('/api/observe/disconnect')), a.click('#observeDisconnect')]);
    const held = (await response.json()).observe.instances.filter(r => r.holding);
    check('断开后服务端持有 ' + remaining + ' 路', held.length === remaining);
    await Promise.all([poll(a), poll(b)]);
    for (const page of [a,b]) {
      check('剩余 ' + remaining + ' 路时恢复主窗口并同步发送权限 ' + (page === a ? 'A' : 'B'),
        !await page.isVisible('#deviceStages') && await page.isVisible('#logGrid')
        && await page.isEnabled('#observeCmdSend') === Boolean(remaining));
      if (remaining) {
        const index = rows.findIndex(r => r.session_id === held[0].session_id);
        const text = await page.innerText('#lines-raw');
        check('收起并排窗口后正文和下载都属于剩余会话 ' + (page === a ? 'A' : 'B'),
          index >= 0 && text.includes(markers[index]) && !text.includes(markers[1-index])
          && (await page.getAttribute('#download-raw', 'href')).includes(held[0].session_id), text);
        await page.click('#terminal-raw');
        const terminal = await page.innerText('#term-raw');
        await page.click('#terminal-raw');
        check('终端只投影剩余会话且不改行视图 ' + (page === a ? 'A' : 'B'),
          terminal.includes(markers[index]) && !terminal.includes(markers[1-index])
          && await page.innerText('#lines-raw') === text, terminal);
      }
    }
  }
}

async function checkSingleContinuation(page) {
  // EchoTransport 分次回吐。等待半行已经可见，确保后续字节走续行路径。
  const emit = async hex => {
    const state = await (await page.request.get(new URL('/api/state', url).href)).json();
    const {instance_id, session_id, opens} = state.observe.instances.find(r => r.holding);
    const res = await page.request.post(new URL('/api/observe/send', url).href, {
      data: {view_mode:'live', instance_id, session_id, opens, mode:'text', text:'@@RAW ' + hex, line_ending:'crlf'},
    });
    if (!res.ok()) throw Error('fixture write failed: ' + res.status());
  };
  await emit('4b4545500d0a50415254'); // KEEP\r\nPART
  const rows = page.locator('#lines-raw .log-line');
  const partial = rows.filter({hasText:/^PART$/});
  await partial.waitFor();
  const stamp = await partial.getAttribute('data-time');
  const index = await partial.getAttribute('data-src');
  await rows.filter({hasText:/^KEEP$/}).evaluate(row => {
    const range = document.createRange();
    range.selectNodeContents(row);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  });
  await emit('085820590d0a'); // 退格覆盖 T，补齐本行
  const done = rows.filter({hasText:/^PARX Y$/});
  await done.waitFor();
  const selected = await page.evaluate(() => getSelection().toString());
  check('单路续写保留旧行选区、原行号与时间，退格接在半行后',
    selected === 'KEEP' && stamp && await done.getAttribute('data-time') === stamp
    && await done.getAttribute('data-src') === index && !await partial.count(), JSON.stringify({selected,stamp,index}));
  await page.evaluate(() => getSelection().removeAllRanges());
}

async function checkCompactPorts(page, mode, width, logTop) {
  const chips = await page.evaluate(() => {
    const api = globalThis.PWLogWorkspace.observe;
    const saved = api.sniffBlock();
    const cards = ['confirmed','confirmed','confirmed','unknown','unknown','conflict','unqueryable']
      .map((state,i) => ({port:'P'+i, num:i+1, software_version:"v1.2", available:i!==6, identity_state:state,
        observation:{identity_fields:i<3 ? {project:'module-demo'} : {}}}));
    try {
      api.showSniffProgress({progress:{state:'running'}, partial:{cards,pending:[]}}, true);
      const host = document.getElementById('sniffCards');
      const rows = [...host.querySelectorAll('.sniff-card')];
      return {visible:rows.filter(r => r.getBoundingClientRect().right <= host.getBoundingClientRect().right+1).length,
        top:Math.round(document.getElementById('logWorkspace').getBoundingClientRect().top+scrollY),
        widths:rows.map(r=>r.offsetWidth), heights:rows.map(r=>r.offsetHeight),
        title:rows[0].title, aria:rows[0].querySelector('input').getAttribute('aria-label'),
        names:rows.map(r=>r.innerText), disabled:rows.map(r=>r.querySelector('input').disabled)};
    } finally { api.showSniffProgress(saved, false); }
  });
  check(mode + ' 单行端口紧凑排列且不移动日志 ' + width, chips.heights.every(h=>h>0 && h<=34)
    && chips.widths.every(w=>w<190) && chips.visible >= (width>=1200 ? 5 : 2)
    && chips.top === logTop, JSON.stringify({logTop, ...chips}));
  check(mode + ' 无身份可选，冲突和不可用仍清晰', chips.names[3].includes('?') && !chips.disabled[3]
    && chips.names[5].includes('冲突') && chips.names[6].includes('不可用') && chips.disabled[6], JSON.stringify(chips));
  check(mode + ' 具名设备只显示端口和名称，版本可核对',
    chips.names[0].replace(/\s/g, '') === 'P0module-demo' && chips.title.includes('v1.2')
    && chips.aria?.includes('module-demo') && chips.aria.includes('v1.2'), JSON.stringify(chips));
}

async function checkObservationHistory(browser) {
  const page = await browser.newPage({viewport:{width:1280,height:800}});
  page.setDefaultTimeout(10000);
  const id = "20250101-163000-live-demo";
  const row = page.locator('#runsBody tr[data-history-id="' + id + '"]');
  const rows = page.locator("#runsBody .history-row");
  const open = async () => {
    await page.goto(url);
    await page.click('.mode-btn[data-mode="offline"]');
    await page.locator("#historyTools").scrollIntoViewIfNeeded();
    await page.locator("#historyCount").filter({hasText:"/2"}).waitFor();
  };
  try {
    await open();
    check("历史每页 20 条，旧记录不占首页", await rows.count() === 20 && !await row.count());
    await page.click("#historyNext");
    await row.waitFor();
    await row.getByRole("button",{name:"收藏"}).click();
    await row.getByText("命名",{exact:true}).click();
    const edit = row.locator("input");
    await edit.fill("现场 <A>");
    await page.waitForTimeout(2200);
    await edit.press("Enter");
    check("名称按文本显示，编辑跨轮询不丢失且不打开会话",
      await row.locator("strong").innerText() === "现场 <A>" && !(await page.innerText("#offlineState")).includes(id));
    await open();
    await page.click("#historyStars");
    await row.waitFor();
    check("刷新后可从收藏取回第二页记录", await rows.count() === 1 && await row.locator("strong").innerText() === "现场 <A>");
    await page.fill("#historySearch","现场");
    await page.fill("#historyDate","2025-01-01");
    await page.getByText("没有匹配的记录",{exact:true}).waitFor();
    await page.fill("#historyDate","2025-01-02");
    await row.waitFor();
    await page.fill("#historySearch","unmatched");
    await page.getByText("没有匹配的记录",{exact:true}).waitFor();
    await page.click("#historyReset");
    for (const term of ["DEMO-0", "probe-0", id]) {
      await page.fill("#historySearch",term);
      await row.waitFor();
      check("筛选历史 " + term, await rows.count() === 1);
    }
    await row.getByRole("button",{name:"取消收藏"}).click();
    await row.getByText("改名",{exact:true}).click();
    await row.locator("input").fill("");
    await row.locator("input").press("Enter");
    check("清除名称与收藏", !await row.locator("strong").count() && await row.locator('[aria-pressed="false"]').count() === 1);
    await row.locator("a").first().click();
    await page.locator("#offlineState").filter({hasText:id}).waitFor();
    await page.locator('#sessionPick option[value="' + id + '"]').waitFor({state:"attached"});
    check("旧记录回看后可在原下拉框定位", await page.locator('#sessionPick option[value="' + id + '"]').count() === 1);
    await page.setViewportSize({width:390,height:844});
    await page.locator("#historyTools").scrollIntoViewIfNeeded();
    check("窄屏历史工具栏不撑宽页面", await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  } finally { await page.close(); }
}

async function checkHistoryLayout(browser, width) {
  const page = await browser.newPage({viewport:{width, height:900}});
  page.setDefaultTimeout(10000);
  const id = '20260101-120000-demo-demo';
  const measure = () => page.evaluate(() => {
    const box = document.getElementById('logWorkspace').getBoundingClientRect();
    return { top: box.top + scrollY, overflow: document.documentElement.scrollWidth - innerWidth };
  });
  try {
    for (const failed of [false, true]) {
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      const pending = page.waitForRequest("**/api/runs/" + id);
      await page.route('**/api/runs/' + id, async route => {
        const response = await route.fetch();
        const body = await response.json();
        if (failed) {
          body.report.result = 'FAIL';
          body.report.failure_reason = '失败原因'.repeat(60);
          Object.assign(body.report.steps[1], {status:'fail', detail:'长说明'.repeat(80) + 'END'});
        }
        await gate;
        await route.fulfill({response, json:body});
      }, {times:1});
      let before;
      try {
        if (failed) await page.reload();
        else await page.goto(url + '#run=' + id);
        await pending;
        await page.locator('#autoPanel').waitFor();
        before = await measure();
        check('历史返回前步骤不预判 ' + width,
          await page.locator('#steps li[data-status="unknown"]').count() === 6);
      } finally { release(); }
      await page.locator('#runSub[data-result="' + (failed ? 'FAIL' : 'PASS') + '"]').waitFor();
      await waitForText(page, 'lines-raw', 'demo run finished', 5000);
      if (failed) {
        const message = page.locator('#runMessage').filter({hasText:'失败原因'});
        await message.waitFor();
        check('失败原因可读到末尾 ' + width, await message.evaluate(el => {
          el.scrollTop = el.scrollHeight;
          return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
        }));
        const readable = await page.locator('#steps li[data-status="fail"] .step-detail').evaluate(el => {
          el.scrollTop = el.scrollHeight;
          return el.textContent.endsWith('END') && el.clientHeight > 0
            && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
        });
        check('长步骤说明可读到末尾 ' + width, readable);
      }
      const after = await measure();
      await page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
      const polled = await measure();
      const metrics = JSON.stringify({width,failed,before,after,polled});
      console.log('自动验证历史位置 ' + metrics);
      check('历史步骤和结果加载不移动日志 ' + width + (failed ? ' 失败' : ' 通过'),
        [after,polled].every(m => m.top === before.top && m.overflow <= 2)
        && await page.locator('#steps li:visible').count() === 6, metrics);
      await shot(page, 'auto-history-' + width + (failed ? '-fail' : '-pass') + '.png');
    }
  } finally { await page.close(); }
}

async function checkAutoPorts(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  const runs = [];
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/run') runs.push(r.url()); });
  try {
    // 前面的实时测试可留下会话。显式加载同一份历史，等步骤栏就绪再测嗅探。
    await page.goto(url + '#run=20260101-120000-demo-demo');
    await waitForText(page, 'lines-raw', 'demo run finished', 5000);
    const top = () => page.locator('#logWorkspace').evaluate(el => Math.round(el.getBoundingClientRect().top + scrollY));
    const before = await top();
    await page.click('#sniffBtn');
    await page.locator('#sniffCards .sniff-card:not(.pending) input:enabled').nth(1).waitFor();
    await page.waitForFunction(() => !document.getElementById('sniffBtn').disabled);
    await checkCompactPorts(page, 'auto', width, before);
    const card = await cardByPort(page, declaredPort);
    await card.click();
    await page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
    check('自动验证选口刷新后保留目标且不启动 ' + width,
      await card.locator('input').isChecked() && (await page.innerText('#portStatus')).includes(declaredPort)
      && !runs.length && await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 2));
    await shot(page, 'auto-ports-' + width + '.png');
  } finally { await page.close(); }
}

async function checkLiveIdentity(browser, width = 1280) {
  const page = await browser.newPage({ viewport: { width, height: 900 } });
  page.setDefaultTimeout(12000);
  const position = () => page.evaluate(() => {
    const top = id => Math.round(document.getElementById(id).getBoundingClientRect().top + scrollY);
    return { logs: top('logWorkspace'), input: top('observeCmdInput'),
      overflow: document.documentElement.scrollWidth - innerWidth };
  });
  try {
    await page.goto(url);
    await page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
    await page.click('.mode-btn[data-mode="live"]');
    const initial = await position();
    await page.click('#sniffBtn');
    await page.locator('#sniffCards .sniff-card:not(.pending) input:enabled').nth(1).waitFor();
    const card = await cardByPort(page, declaredPort);
    check('端口选择区保留嗅探依据且不重复常驻状态',
      !(await card.innerText()).includes('嗅探已回应') && (await card.getAttribute('title')).includes('嗅探已回应'));
    await checkCompactPorts(page, 'live', width, initial.logs);
    await pickCard(page, card, '复核身份');
    const picked = await position();
    await page.click('#observeConnect');
    await page.waitForFunction(() => document.getElementById('observeState').dataset.state === 'connected'
      && document.getElementById('identChip').textContent === '项目与构建号一致', null, {timeout:6000});
    check('单设备默认直接在原始串口输入', await page.isVisible('#pane-raw #observeCmdInput'));
    await page.locator('#observeCmdInput').waitFor();
    const online = await position();
    if (width <= 640) {
      const firstPane = await page.locator('#logGrid .log-pane:visible').evaluateAll(panes =>
        panes.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0]?.id);
      check('窄屏单路优先显示原始串口', firstPane === 'pane-raw', firstPane);
    }
    if (width >= 1280) {
      const rails = await page.locator('#logGrid .log-pane[data-collapsed="1"]:visible')
        .evaluateAll(nodes => nodes.map(el => el.offsetWidth));
      check('折叠标签留足标题宽度', rails.every(w => w >= 24), JSON.stringify(rails));
      const sendBottom = await page.locator('#observeCmdSend').evaluate(el => el.getBoundingClientRect().bottom + scrollY);
      check('桌面首屏可直接发送', sendBottom <= page.viewportSize().height, String(sendBottom));
    }
    await page.click('#liveTestsMenu summary');
    check('主动打开受控用例不挤动工作台', await page.isVisible('#liveTestPanel')
      && await page.locator('#liveTestPanel').evaluate(el => el.offsetWidth > 240)
      && (await position()).logs === online.logs);
    await page.keyboard.press('Escape');
    await shot(page, 'live-stable-' + width + '.png');
    check('连接后不自动展开诊断、测试和成功消息', !await page.isVisible('#diskLine')
      && !await page.isVisible('#liveTestCases') && !await page.isVisible('#observeMessage'));
    await page.click('#identDetailBtn');
    check('无解码能力不会误报字典不匹配', !await page.isVisible('#identDict')
      && await page.innerText('#identDecode') === '解码不适用');
    check('详情披露复核范围', (await page.innerText('#identDetail')).includes('未核验构建产物'));
    const detail = await position();
    await page.click('#identDetailBtn');
    await page.route('**/api/observe/send', route => route.fulfill({status:409,
      json:{error:'模拟串口写入失败' + '很长的诊断说明'.repeat(65)}}), {times:1});
    await page.fill('#observeCmdInput', 'test');
    await page.press('#observeCmdInput', 'Enter');
    await waitForText(page, 'observeMessage', '发送失败', 4000);
    const error = await position();
    check('发送失败仍有可见原因', await page.isVisible('#observeMessage'));
    await page.fill('#observeCmdInput', 'try-again');
    await page.press('#observeCmdInput', 'Enter');
    await waitForText(page, 'lines-raw', 'try-again', 5000);
    const sent = await position();
    check('成功后保留日志并撤销上次发送错误', !await page.isVisible('#observeMessage'));
    check('发送与失败不挤动输入框', online.input === error.input && online.input === sent.input,
      JSON.stringify({online,error,sent}));
    await page.fill('#observeCmdInput', 'draft');
    await page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
    check('轮询保持草稿和输入焦点', await page.inputValue('#observeCmdInput') === 'draft'
      && await page.locator('#observeCmdInput').evaluate(el => document.activeElement === el));
    if (width >= 1200) {
      await checkTimestamp(page.locator('#pane-raw'), 'try-again');
      await checkReading(page, page.locator('#logGrid'));
      await checkSingleContinuation(page);
    }
    await page.click('#observeDisconnect');
    await waitForText(page, 'identChip', '上次连接', 5000);
    const offline = await position();
    const stages = {initial,picked,online,detail,error,sent,offline};
    console.log('实时观察布局', width, JSON.stringify(stages));
    check('各状态保持工作台顶边且页面无横向溢出 ' + width,
      Object.values(stages).every(s => s.logs === picked.logs && s.overflow <= 1), JSON.stringify(stages));
    check('断开后计数悬停保留上次会话来源',
      /上次会话.*TX [1-9]\d* B.*RX [1-9]\d* B/.test(await page.getAttribute('#observeCounters', 'title')));
  } finally { await page.close(); }
}

async function checkFlashConsent(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5500);
  const requests = [];
  page.on('pageerror', e => console.log('自动验证页面异常', e.message));
  page.on('request', r => {
    if (new URL(r.url()).pathname === '/api/run') requests.push(r.postDataJSON());
  });
  try {
    await page.goto(process.env.PW_E2E_FLASH_URL);
    await page.click('.mode-btn[data-mode="auto"]');
    await page.click('#moreToggle');
    await page.check('#flashConfirm');
    await page.waitForResponse(r => new URL(r.url()).pathname === '/api/state');
    check('等待状态刷新不消耗本次覆盖授权', await page.isChecked('#flashConfirm'));
    await page.click('#startRun');
    await page.locator('#riskDialog[open]').waitFor();
    await page.click('#riskCancel');
    check('取消本次烧录后零请求且需重新勾选', !requests.length && !await page.isChecked('#flashConfirm'));
    await page.click('#startRun');
    check('不重新勾选不能再次进入烧录确认', !requests.length && !await page.isVisible('#riskDialog'));
    await page.check('#flashConfirm');
    await page.click('#startRun');
    await page.locator('#riskDialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#riskDialog').waitFor({state:'hidden'});
    check('Esc 取消也不发送或保留授权', !requests.length && !await page.isChecked('#flashConfirm'));
    await page.check('#flashConfirm');
    await page.click('#startRun');
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/run'),
      page.click('#riskOk'),
    ]);
    check('真实 Web 入口只提交一次双确认且不复用勾选', response.status() === 202
      && requests.length === 1 && requests[0].confirm_flash === true && requests[0].allow_overwrite === true
      && !await page.isChecked('#flashConfirm'), String(response.status()));
  } finally { await page.close(); }
}

async function launchBrowser() {
  const attempts = [
    ['playwright 自带 Chromium', {}],
    ['Edge（channel=msedge）', { channel: 'msedge' }],
    ['Chrome（channel=chrome）', { channel: 'chrome' }],
  ];
  if (process.env.PW_E2E_EXECUTABLE) {
    attempts.push(['环境变量指定的可执行文件', { executablePath: process.env.PW_E2E_EXECUTABLE }]);
  }
  const errors = [];
  for (const [label, options] of attempts) {
    try {
      const browser = await chromium.launch(Object.assign({ headless: true }, options));
      console.log('      浏览器：' + label);
      return browser;
    } catch (error) {
      errors.push(label + '：' + String(error.message).split('\n')[0].slice(0, 140));
    }
  }
  console.log('SKIP: 本机没有能起来的 Chromium / Edge / Chrome');
  for (const line of errors) console.log('      ' + line);
  return null;
}

(async () => {
  const browser = await launchBrowser();
  if (!browser) {
    console.log('RESULT: 跳过（没有可用的浏览器，这一项**没有**验证）');
    process.exit(0);
  }
  try {
    await checkObservationHistory(browser);
    await checkRowBytes(browser);
    await checkQuickFirstUse(browser);
    await runDesktop(browser);
    await runNarrow(browser);
    await checkIndependentDevices(browser);
    await checkLiveIdentity(browser);
    await checkLiveIdentity(browser, 390);
    await checkHistoryLayout(browser, 1280);
    await checkHistoryLayout(browser, 390);
    await checkAutoPorts(browser, 1280);
    await checkAutoPorts(browser, 390);
    await checkFlashConsent(browser);
    await checkQuickCommands(browser);
  } finally {
    await browser.close();
  }
  console.log('');
  if (failures.length) {
    console.log('RESULT: ' + failures.length + ' 条失败 —— ' + failures.join('；'));
    process.exit(1);
  }
  console.log('RESULT: 全部通过（桌面 1280×800 + 窄屏 390×844：嗅探 / 选择 / 连接 / 终端收发 / '
    + '断开重连 / 三种模式 / 布局不溢出）');
  process.exit(0);
})().catch((error) => {
  console.log('FAIL 浏览器 E2E 抛出异常：' + (error && error.stack));
  console.log('RESULT: 1 条失败 —— 浏览器 E2E 抛出异常');
  process.exit(1);
});
