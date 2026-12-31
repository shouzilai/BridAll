// 仅由 live_perf.js 在隔离的模拟台架调用。先切换查看状态，再投递相同负载。
'use strict';
const fs = require('fs');
const assert = require('node:assert/strict');

module.exports = async function prepareBytes(browser, page, routes, mode) {
  const system = await browser.newBrowserCDPSession();
  const cdp = await page.context().newCDPSession(page);
  const processes = async () => (await system.send('SystemInfo.getProcessInfo')).processInfo
    .map(p=>p.id).sort((a,b)=>a-b);
  const sample = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const heap = await cdp.send('Runtime.getHeapUsage');
    const {nodes} = await cdp.send('Memory.getDOMCounters');
    return {js:heap.usedSize, nodes};
  };
  const pane = page.locator('#deviceStages [data-instance-id="' + routes[0] + '"]');
  const host = pane.locator('[id^="lines-raw--"]');
  const rows = host.locator('.log-line').filter({hasText:/^BYTE /});
  const details = host.locator('.byte-detail');
  const requests = [];
  page.on('request', req=>{
    if (req.url().includes('/evidence/')) requests.push(req.url().split('/').pop());
  });
  fs.writeFileSync('seed', '1');
  await rows.nth(7).waitFor();
  await page.waitForTimeout(500);
  const pids = await processes();
  const before = await sample();
  const repeat = mode === 'repeat';
  const opened = {unused:0, hover:0, one:1, five:5, closed:5, repeat:5}[mode];
  const timings = [];
  const cycles = repeat ? 20 : 1;
  const expectedCount = mode==='closed' || repeat ? 0 : opened;
  async function checkpoint(label) {
    const data = await sample();
    fs.writeFileSync('checkpoint.tmp', JSON.stringify({label, pids, ...data}));
    fs.renameSync('checkpoint.tmp', 'checkpoint.json');
    while (fs.existsSync('checkpoint.json')) await page.waitForTimeout(10);
  }
  if (repeat) await checkpoint('start');
  for (let cycle=1;cycle<=cycles;cycle++) {
    for (let i=0;i<Math.max(opened, mode==='hover'?1:0);i++) {
      const row = rows.nth(i);
      await row.hover({position:{x:6,y:6}});
      const eye = row.locator('.byte-eye');
      await eye.waitFor();
      if (!opened) break;
      const started = performance.now();
      await eye.click();
      const code = row.locator('.byte-detail code');
      await code.first().waitFor();
      timings.push(Math.round(performance.now() - started));
      const expected = Buffer.concat([Buffer.from('BYTE '+i+' '), Buffer.from([0,8,255,65,13,10])]);
      assert.deepEqual(Buffer.from((await code.allTextContents()).join('').replaceAll(' ',''),'hex'),expected);
    }
    if (mode!=='hover') await page.mouse.move(1,1);
    if (repeat) await checkpoint('open-' + cycle);
    if (!expectedCount && opened) await page.keyboard.press('Escape');
    assert.equal(await details.count(), expectedCount);
    if (repeat) await checkpoint('closed-' + cycle);
  }
  const active = await sample();
  fs.writeFileSync('processes.json',JSON.stringify(pids));
  return async () => {
    assert.deepEqual(await processes(),pids,'测量期间浏览器进程组发生变化');
    assert.equal(await details.count(),expectedCount);
    assert.equal(requests.filter(name=>name==='raw.bin').length,opened * cycles);
    assert.equal(requests.filter(name=>name==='io_events.jsonl').length,opened * cycles);
    const end = await sample();
    await page.keyboard.press('Escape');
    assert.equal(await details.count(),0);
    const closed = await sample();
    await system.detach();
    await cdp.detach();
    return {mode, before, active, end, closed, requests:requests.length, click_ms:timings};
  };
};
