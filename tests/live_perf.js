// 由 live_perf.py 启动。只对临时服务的模拟端口执行嗅探和连接，不发送命令。
'use strict';
const fs = require('fs');
const {chromium} = require('playwright');
const {url, ports, lines, seconds, profile} = JSON.parse(process.argv[2]);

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
        rows:host.querySelectorAll(':scope > .log-line').length})).filter(host => host.rows));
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
        for (const el of record.addedNodes) {
          const match = /^PERF (\d+) (\d+) (\d+) /.exec(el.textContent);
          if (!match) continue;
          if (+match[1] !== index || +match[2] >= lines) { wrong++; continue; }
          if (seen[index].has(+match[2])) continue;
          if (+match[2] < lastSeq[index]) reordered++;
          lastSeq[index] = +match[2];
          seen[index].add(+match[2]);
          pending.push([+match[3], +match[2] >= limit]);
        }
      }
    });
    observer.observe(host, {childList:true});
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
  window.finishLoad = () => {
    ended = true;
    monitors.forEach(m => m.disconnect());
    function summary(values) {
      values.sort((a,b) => a-b);
      const at = p => values.length ? Math.round(values[Math.ceil(values.length*p)-1]) : null;
      return {p50:at(.5), p95:at(.95), max:at(1)};
    }
    return {seen:seen.map(s=>s.size), wrong_route:wrong, reordered,
      mounted:hosts.map(host => host.childElementCount), limit,
      tail_gap_px:hosts.map(host => Math.round(host.scrollHeight - host.clientHeight - host.scrollTop)),
      latency_ms:summary(latencies), after_limit_ms:summary(afterTrim),
      frame_ms:summary(frames), frames_over_50ms:frames.filter(t=>t>50).length};
  };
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
    await page.evaluate(instrument, {routes, lines});
    const finishProfile = profile ? await startProfile(page) : null;
    fs.writeFileSync('ready', '1');
    try {
      await page.waitForFunction(() => window.loadComplete(), null, {timeout:seconds*1000+10000, polling:100});
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error; // 超时仍报告缺行和落盘结果
    }
    const metrics = await page.evaluate(() => window.finishLoad());
    if (finishProfile) metrics.profile = await finishProfile();
    console.log(JSON.stringify({...metrics, page_errors:errors, chromium:browser.version()}));
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
