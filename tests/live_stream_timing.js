// 用可控时钟推进真实队列，避免用墙钟判定“是否又等了一帧”。
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function stream() {
  let now = 0, id = 0;
  const timers = new Map(), seen = [];
  const ctx = vm.createContext({
    performance: {now: () => now},
    setTimeout(fn, delay) { timers.set(++id, {fn, at: now + delay}); return id; },
    clearTimeout(timer) { timers.delete(timer); },
  });
  for (const name of ['model/stream', 'features/live-stream']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../tools/webconsole/static/js', name + '.js'), 'utf8'), ctx);
  }
  const models = ctx.PWModelStream;
  const state = {queue: [], shed: models.createShedState()};
  const feature = ctx.PWFeatureLiveStream.createLiveStreamFeature({
    dom: () => null, state, api: {}, models: {...models, eventToSource: e => ({source: e.kind})},
    hooks: {laneStore: () => ({}), noteRenderedEvent() {}, updateButtons() {},
      termFeedEvent: () => seen.push('bytes'),
      feed: (_, source, line) => { seen.push(line); return 0; },
      continueLine: (_, source, line) => seen.push(line)},
  });
  function advance(ms) {
    now += ms;
    for (const [key, timer] of timers) {
      if (timer.at <= now) { timers.delete(key); timer.fn(); }
    }
  }
  const raw = (line, extra) => feature.handleEvent({kind:'raw', origin:'live', line, ...extra});
  return {advance, raw, seen, feature, state, models};
}

{
  const {advance, raw, seen, feature} = stream();
  raw('', {kind:'term'});
  raw('prompt');
  advance(1);
  assert.deepEqual(seen, ['bytes', 'prompt'], '零散实时行连同先到的字节及时出队');
  advance(16);
  raw('old');
  feature.resetShed();
  advance(50);
  assert.deepEqual(seen, ['bytes', 'prompt'], '重置后不重放旧行');
}
{
  const {advance, raw, seen, state} = stream();
  raw('1'); raw('2'); advance(15);
  assert.deepEqual(seen, [], '突发行继续按批处理');
  advance(1);
  assert.deepEqual(seen, ['1', '2']);
  assert.equal(state.shed.batches, 1);
  raw('3'); raw('tail', {continuation:true});
  assert.deepEqual(seen, ['1','2','3','tail'], '续写不超越新行');
}
{
  const {advance, raw, seen, state, models} = stream();
  raw('history', {replay:true}); advance(15);
  assert.deepEqual(seen, []);
  advance(1);
  state.shed = models.shedAfterFlush(state.shed, 1, 25);
  raw('slow'); advance(31);
  assert.deepEqual(seen, ['history'], '慢批退让不可被提前刷新绕过');
  advance(1);
  assert.deepEqual(seen, ['history', 'slow']);
}
{
  const {advance, raw, seen} = stream();
  // 持续采集按 50 ms 分块。下一块的第一行可能先于其余行到达。
  for (let i = 0; i < 20; i++) raw(String(i));
  advance(16);
  advance(34);
  raw('20'); advance(1);
  assert.equal(seen.length, 20, '大批之后的第一行仍等待同批字节');
  raw('21'); advance(15);
  assert.deepEqual(seen.slice(-2), ['20','21']);
  advance(100); raw('prompt'); advance(1);
  assert.equal(seen.at(-1), 'prompt', '停流后恢复低延迟');
}
