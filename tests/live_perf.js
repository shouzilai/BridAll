// 由 live_perf.py 启动。只对临时服务的模拟端口执行嗅探和连接，不发送命令。
'use strict';
const fs = require('fs');
const {chromium} = require('playwright');
require('./live_stream_timing.js');
const {url, ports, lines, seconds, profile, mixed, interact, byteView} = JSON.parse(process.argv[2]);

// 只在投递前后取样。计时器是渲染进程累计值，堆大小是快照，不能当作进程内存。
async function startProfile(page) {
  const session = await page.context().newCDPSession(page);
  await session.send('Performance.enable');
  async function sample() {
    const {metrics} = await session.send('Performance.getMetrics');
    return Object.fromEntries(metrics.map(({name, value}) => [name, value]));
  }
  const start = await sample();
  return async () => {
    const end = await sample();
    const deltaMs = key => Math.round((end[key] - start[key]) * 1000);
    const logRows = await page.locator('.log-lines').evaluateAll(hosts => hosts
      .map(host => ({id:host.id, visible:!!host.getClientRects().length,
        rows:host.querySelectorAll('.log-line').length})).filter(host => host.rows));
    await session.detach();
    return {style_ms:deltaMs('RecalcStyleDuration'), layout_ms:deltaMs('LayoutDuration'),
      script_ms:deltaMs('ScriptDuration'), layouts:end.LayoutCount - start.LayoutCount,
      js_heap_bytes:end.JSHeapUsedSize, log_rows:logRows};
  };
}

function instrument({routes, lines}) {
  const seen = routes.map(() => new Set());
  const lastSeq = routes.map(() => -1);
  const latencies = [], frames = [], pending = [], afterTrim = [], hosts = [];
  const limit = globalThis.PWModelLogSource.MAX_LINES;
  let wrong = 0, reordered = 0, last = performance.now(), ended = false;
  const monitors = routes.map((route, index) => {
    const selector = routes.length === 1 ? '#lines-raw'
      : '#deviceStages [data-instance-id="' + route + '"] [id^="lines-raw--"]';
    const host = document.querySelector(selector);
    if (!host || !host.getClientRects().length) throw Error('missing raw pane ' + index);
    hosts.push(host);
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          const rows = node.matches('.log-line') ? [node] : node.querySelectorAll('.log-line');
          for (const el of rows) {
            // 末尾空格只存在于原始证据里，最短的显示行在时间戳处结束。
            const match = /^PERF (\d+) (\d+) (\d+)(?: |$)/.exec(el.textContent);
            if (!match) continue;
            if (+match[1] !== index || +match[2] >= lines) { wrong++; continue; }
            if (seen[index].has(+match[2])) continue;
            if (+match[2] < lastSeq[index]) reordered++;
            lastSeq[index] = +match[2];
            seen[index].add(+match[2]);
            pending.push([+match[3], +match[2] >= limit]);
          }
        }
      }
    });
    observer.observe(host, {childList:true, subtree:true});
    return observer;
  });
  function frame() {
    if (ended) return;
    const now = performance.now();
    frames.push(now - last);
    last = now;
    // 渲染节点首次加入后的下一次动画帧。此值包含服务端采集、事件传递、排队和 DOM 更新。
    const wall = Date.now();
    for (const [stamp, trimmed] of pending) {
      latencies.push(wall - stamp);
      if (trimmed) afterTrim.push(wall - stamp);
    }
    pending.length = 0;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  window.loadComplete = () => latencies.length === lines * routes.length;
  window.loadProgress = index => lastSeq[index];
  window.finishLoad = () => {
    ended = true;
    monitors.forEach(m => m.disconnect());
    function summary(values) {
      values.sort((a,b) => a-b);
      const at = p => values.length ? Math.round(values[Math.ceil(values.length*p)-1]) : null;
      return {p50:at(.5), p95:at(.95), max:at(1)};
    }
    return {seen:seen.map(s=>s.size), wrong_route:wrong, reordered,
      mounted:hosts.map(host => host.querySelectorAll('.log-line').length), limit,
      tail_gap_px:hosts.map(host => Math.round(host.scrollHeight - host.clientHeight - host.scrollTop)),
      latency_ms:summary(latencies), after_limit_ms:summary(afterTrim),
      frame_ms:summary(frames), frames_over_50ms:frames.filter(t=>t>50).length};
  };
}

// 只用于交互回归，不将用户暂停计入正常收数基线。第二路作为独立的收数进度参照。
async function readDuringLoad(page, routes) {
  const pane = i => page.locator('#deviceStages [data-instance-id="' + routes[i] + '"]');
  const raw = i => pane(i).locator('[id^="lines-raw--"]');
  const button = name => pane(0).locator('[id^="' + name + '-raw--"]');
  const limit = await page.evaluate(()=>globalThis.PWModelLogSource.MAX_LINES);
  if (lines * (seconds - 5) / seconds < limit) throw Error('need at least 5 s of data after trimming starts');
  // 依据已收到的序号等待，避免轮询恰好错过已回收的行。
  await page.waitForFunction(n=>window.loadProgress(0)>=n, limit, {timeout:seconds*1000});
  await raw(0).hover();
  await page.mouse.wheel(0,-5400);
  await page.waitForTimeout(350);
  const anchor = () => raw(0).evaluate(host=>{
    const box = host.getBoundingClientRect();
    const row = document.elementFromPoint(box.left+20, box.top+70)?.closest('.log-line');
    return [row?.dataset.src, row?.dataset.time, row?.getBoundingClientRect().top - box.top];
  });
  const before = await anchor();
  await page.waitForTimeout(750);
  const after = await anchor();
  if (!before[0] || !before[1] || before[0]!==after[0] || before[1]!==after[1]
      || Math.abs(before[2]-after[2])>1) throw Error('reading moved on append');
  const box = await raw(0).boundingBox();
  await page.mouse.move(box.x+15, box.y+40);
  await page.mouse.down();
  await page.mouse.move(box.x+210, box.y+155, {steps:12});
  await page.mouse.up();
  const selected = await page.evaluate(()=>getSelection().toString());
  await page.waitForTimeout(400);
  if (!selected || selected!==await page.evaluate(()=>getSelection().toString())) throw Error('drag lost');
  await page.evaluate(()=>getSelection().removeAllRanges());
  await button('tail').click();
  await button('pause').click();
  const last = () => raw(0).locator('.log-line').last().getAttribute('data-src');
  const frozen = await last();
  await page.waitForFunction(n=>window.loadProgress(1)===n, lines-1, {timeout:seconds*1000});
  if (await last() !== frozen) throw Error('pause moved');
  await button('pause').click();
}

// 在计时结束后复核保留行、跨屏选区、旧行定位与跳尾，期间不再注入数据。
async function checkReading(page, route, limit) {
  const single = ports.length === 1;
  const pane = page.locator(single ? '#logGrid' : '#deviceStages [data-instance-id="' + route + '"]');
  const selector = name => single ? '#' + name + '-raw' : '[id^="' + name + '-raw--"]';
  const control = name => pane.locator(selector(name));
  const host = control('lines');
  const keep = Math.min(lines, limit);
  const elHandle = await host.elementHandle();
  const compact = async () => {
    if (keep < 1500) return;
    await page.waitForFunction(({el,keep})=>el.querySelectorAll('.log-line').length < keep/2,
      {el:elHandle, keep}, {timeout:2500});
  };
  await compact();
  const mounted = await host.locator('.log-line').count();
  await host.hover();
  await page.mouse.wheel(0,-800);
  await page.waitForFunction(el => el.scrollHeight-el.scrollTop-el.clientHeight>100, elHandle);
  const pageTop = await page.evaluate(()=>scrollY);
  await host.evaluate(el=>{ el.scrollTop = 0; });
  await page.waitForFunction(({el,seq})=>{
    const first = el.querySelector('.log-line');
    if (!first?.textContent.startsWith('PERF 0 '+seq+' ')) return false;
    const offset = first.getBoundingClientRect().top - el.getBoundingClientRect().top;
    return offset >= 0 && offset <= 8 && first.offsetHeight > 0;
  }, {el:elHandle,seq:lines-keep});
  if (await page.evaluate(()=>scrollY) !== pageTop) throw Error('outer page moved');
  await compact();
  await control('menu').click();
  await control('selectall').click();
  await page.waitForFunction(n=>getSelection().toString().includes('PERF 0 '+n+' '), lines-1);
  const query = await host.evaluate((el, {keep, lines}) => {
    const rows = [...el.querySelectorAll('.log-line')].filter(row=>row.textContent.startsWith('PERF '));
    const bad = rows.findIndex((row,i)=>!row.textContent.startsWith('PERF 0 '+(lines-keep+i)+' '));
    if (rows.length !== keep || bad !== -1) {
      throw Error('retained sequence mismatch: '+JSON.stringify({count:rows.length, bad, actual:rows[bad]?.textContent}));
    }
    const selection = getSelection();
    if (selection.toString().trim().split(/\r?\n/).length !== keep) throw Error('select all mismatch');
    const range = document.createRange();
    range.setStartBefore(rows[14]);
    range.setEndAfter(rows[333]);
    selection.removeAllRanges();
    selection.addRange(range);
    const copy = selection.toString().trim().split(/\r?\n/);
    selection.removeAllRanges();
    if (copy.length !== 320 || copy.some((line,i)=>line!==rows[i+14].textContent)) {
      throw Error('selection mismatch: ' + copy.length);
    }
    return rows[185].textContent.split(' ').slice(0,3).join(' ')+' ';
  }, {keep, lines});
  await compact();
  if (await control('selectall').isVisible()) await control('menu').click();
  if (!await control('search').isVisible()) await control('fold').click();
  await control('regex').click();
  await control('search').fill('[');
  await control('search').press('Enter');
  await pane.locator(selector('search') + '[data-error="1"]').waitFor();
  await control('search').fill(query);
  await control('search').press('Enter');
  await pane.locator(selector('search') + '[data-error=""]').waitFor();
  await control('next').click();
  const visible = await host.evaluate(el=>{
    const row = el.querySelector('.log-line[data-current="1"]');
    const box = el.getBoundingClientRect(), hit = row?.getBoundingClientRect();
    return hit && hit.bottom > box.top && hit.top < box.bottom;
  });
  if (!visible) throw Error('search result outside viewport');
  await control('regex').click();
  await control('search').fill('');
  await control('search').press('Enter');
  await control('tail').click();
  await control('menu').click();
  const wrap = pane.locator('.log-pane[data-source="raw"] button:text-is("自动换行")');
  await wrap.click();
  if (!await host.evaluate((el, mixed)=>el.dataset.wrap==='0' && (!mixed || el.scrollWidth>el.clientWidth), mixed)) {
    throw Error('long line not horizontally scrollable');
  }
  await wrap.click();
  await control('menu').click();
  await control('full').click();
  await control('full').click();
  await control('tail').click();
  await page.waitForFunction(el=>el.scrollHeight-el.scrollTop-el.clientHeight<=8, await host.elementHandle());
  await page.waitForTimeout(300);
  const gap = await host.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight);
  if (gap > 8) throw Error('tail moved after layout: ' + gap);
  await compact();
  if (single) {
    // 用阶段卡实测保留区中部的屏外行，行号取证据坐标，不依赖当前 DOM 顺序。
    const seq = lines - Math.floor(keep/2);
    await page.evaluate(seq => {
      const api = globalThis.PWLogWorkspace;
      const source = api.store().sources.raw;
      const i = source.lines.findIndex(s=>s.startsWith('PERF 0 '+seq+' '));
      if (i < 0) throw Error('evidence row missing');
      const n = source.baseIndex + i + 1;
      api.receive({kind:'test_step', origin:'live', case_id:'perf-locate', label:'perf-locate',
        evidence_refs:[{source:'raw',start_line:n-1,anchor_line:n,end_line:n+1}]});
    }, seq);
    await pane.locator('.stage').filter({hasText:'perf-locate'}).locator('.stage-locate').evaluate(b=>b.click());
    await page.waitForFunction(({el,seq})=>{
      const row = el.querySelector('.log-line[data-center="1"]');
      if (!row?.textContent.startsWith('PERF 0 '+seq+' ')) return false;
      const box = el.getBoundingClientRect(), hit = row.getBoundingClientRect();
      return hit.bottom > box.top && hit.top < box.bottom;
    }, {el:elHandle,seq});
    await control('tail').click();
    await compact();
    if (await host.locator('.log-line[data-hit="1"]').count() !== 3) throw Error('lost evidence markers');
  }
  return {selected:320, retained:keep, mounted};
}

// 计时和证据比对的输入不变。停流后走页面事件入口，检验已交给各窗的行能否赶上下一帧。
async function checkEchoFrame(page, routes) {
  await page.evaluate(async ids => {
    const hosts = ids.map(id => document.querySelector(
      '#deviceStages [data-instance-id="' + id + '"] [id^="lines-raw--"]'));
    for (const round of [1, 2]) {
      for (const instance_id of ids) {
        for (let i = 0; i < round; i++) {
          globalThis.PWLogWorkspace.receive({kind:'raw', origin:'live', instance_id,
            line:'echo ' + instance_id + ' ' + round + ' ' + i});
        }
      }
      await new Promise(resolve => requestAnimationFrame(resolve));
      for (const [i, host] of hosts.entries()) {
        const rows = [...host.querySelectorAll('.log-line')].slice(-round);
        if (rows.length !== round || rows.some((row,j) =>
          row.textContent !== 'echo ' + ids[i] + ' ' + round + ' ' + j)) {
          throw Error('echo missing or misrouted on next frame: ' + ids[i]);
        }
        if (host.scrollHeight-host.scrollTop-host.clientHeight > 8) throw Error('echo not at tail');
      }
    }
  }, routes);
}

async function run() {
  const origin = new URL(url).origin;
  if (new URL(url).hostname !== '127.0.0.1') throw Error('local fixture only');
  const browser = await chromium.launch({headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1600,height:900}, serviceWorkers:'block'});
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const req = route.request(), dest = new URL(req.url());
      const allowed = req.method() === 'GET' || (req.method() === 'POST'
        && ['/api/sniff','/api/observe/connect'].includes(dest.pathname));
      return dest.origin === origin && allowed ? route.continue() : route.abort();
    });
    await page.goto(url);
    await page.click('.mode-btn[data-mode="live"]');
    await page.click('#sniffBtn');
    const cards = page.locator('#sniffCards .sniff-card:not(.pending)');
    await cards.nth(ports.length-1).waitFor();
    const actual = await cards.locator('.sniff-port').allTextContents();
    if (actual.length !== ports.length || !ports.every(p => actual.includes(p))) throw Error('fixture mismatch');
    for (let i = 0; i < ports.length; i++) await cards.nth(i).locator('input').check();
    await page.click('#observeConnect');
    let routes;
    const deadline = Date.now() + 20000;
    do {
      await page.waitForTimeout(150);
      const {observe} = await (await page.request.get(url + 'api/state')).json();
      routes = ports.map(p => observe.instances.find(r=>r.port===p && r.state==='connected')?.instance_id);
      if (Date.now() > deadline) throw Error('connection timeout: ' + JSON.stringify(routes));
    } while (!routes.every(Boolean));
    if (ports.length > 1) await page.locator('#deviceStages .device-stage').nth(ports.length-1).waitFor();
    const finishBytes = byteView
      ? await require('./raw_bytes_perf.js')(browser, page, routes, byteView) : null;
    await page.evaluate(instrument, {routes, lines});
    const finishProfile = profile ? await startProfile(page) : null;
    fs.writeFileSync('ready', '1');
    if (interact) await readDuringLoad(page, routes);
    try {
      await page.waitForFunction(() => window.loadComplete(), null, {timeout:seconds*1000+10000, polling:100});
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error; // 超时仍报告缺行和落盘结果
    }
    const metrics = await page.evaluate(() => window.finishLoad());
    if (finishBytes) metrics.byte_view = await finishBytes();
    if (finishProfile) metrics.profile = await finishProfile();
    if ((profile || interact) && lines >= 500 && (ports.length > 1 || lines >= metrics.limit)) {
      metrics.reading = await checkReading(page, routes[0], metrics.limit);
    }
    if ((profile || interact) && ports.length > 1) await checkEchoFrame(page, routes);
    console.log(JSON.stringify({...metrics, interact, page_errors:errors, chromium:browser.version()}));
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
