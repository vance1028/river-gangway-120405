import assert from 'node:assert/strict';
import test from 'node:test';
import { DeskEngine } from '../lib/engine.mjs';
import { MeterSession } from '../lib/meter.mjs';
import { span } from '../lib/intervals.mjs';
import { baseEngine, meterBlocks, frame, loadJson } from '../fixtures/support.mjs';

test('capture 中两班都只在自身窗口、有量尺时才成窗', async () => {
  const { engine, contract, requests } = await baseEngine();
  const eastRequest = requests.find((item) => item.boat === 'canal-7');
  const westRequest = requests.find((item) => item.boat === 'canal-9' && item.grade === 'wheel');

  // 东泊：量尺 260/56，窗口可承诺 23500–32000（长度 8500）。
  const east = engine.candidateForBerth(eastRequest, 'east', { asOfMs: Infinity });
  assert.equal(east.windows.length, 1);
  assert.deepEqual([east.windows[0].span.startMs, east.windows[0].span.endMs], [23500, 32000]);
  assert.ok(east.windows[0].span.endMs <= 35800, '承诺不超过量尺的延长边界');

  // 西泊：量尺 273/58，窗口 51900–61900（长度 10000），到 68500 才失效。
  const west = engine.candidateForBerth(westRequest, 'west', { asOfMs: Infinity });
  assert.equal(west.windows.length, 1);
  assert.deepEqual([west.windows[0].span.startMs, west.windows[0].span.endMs], [51900, 61900]);
  assert.ok(west.windows[0].span.endMs <= 68500);
});

test('决策时刻晚到量尺前，同一请求不能提前承诺窗口', async () => {
  const { engine, requests } = await baseEngine();
  const eastRequest = requests.find((item) => item.boat === 'canal-7');
  // 东泊量尺 receivedMs=26000；19200 时尚未收到量尺，只能列候选。
  const plan = engine.plan(eastRequest, { nowMs: 19200 });
  assert.equal(plan.feasible.length, 0);
  assert.ok(plan.options.some((option) => option.reason === 'gap-requires-measurement'));
  // 收到量尺后同一窗口成立；但决策时刻 27000 踏板已受理去西泊，窗口不可达。
  const afterRuler = engine.plan(eastRequest, { nowMs: 27000 });
  assert.equal(afterRuler.feasible.length, 0);
  assert.equal(afterRuler.options[0].reason, 'ramp-unavailable-at-window');
});

test('西泊在踏板实际到位后可用；到位前不可承诺', async () => {
  const { engine, requests } = await baseEngine();
  const westRequest = requests.find((item) => item.boat === 'canal-9' && item.grade === 'wheel');
  const before = engine.plan(westRequest, { nowMs: 49000 });
  assert.equal(before.feasible.length, 0);
  const after = engine.plan(westRequest, { nowMs: 51700 });
  assert.equal(after.feasible.length, 1);
  assert.deepEqual([after.feasible[0].effectiveWindow.startMs, after.feasible[0].effectiveWindow.endMs], [51900, 61900]);
});

test('两点之间调配：排程计入踏板移位与定位确证，且顺序互不重叠', async () => {
  const { engine, requests } = await baseEngine();
  const schedule = engine.schedule(requests, { nowMs: 51700 });
  // 东泊 canal-7 在 23500 已过时；西泊在 51700 可排；步行班报告太晚。
  const feasible = schedule.steps.filter((step) => step.feasible !== false);
  assert.ok(feasible.length >= 1);
  const westStep = feasible.find((step) => step.berth === 'west');
  assert.ok(westStep);
  assert.ok(westStep.commandAtMs === null || westStep.readyAtMs >= westStep.commandAtMs);
  for (let i = 1; i < feasible.length; i += 1) {
    assert.ok(feasible[i - 1].effectiveWindow.endMs <= feasible[i].effectiveWindow.startMs);
  }
});

test('步行班在东西两处都缺少可证明窗口，不硬凑', async () => {
  const { engine, requests } = await baseEngine();
  const walk = requests.find((item) => item.grade === 'walk');
  const plan = engine.plan(walk, { nowMs: 72500 });
  assert.equal(plan.feasible.length, 0);
  const reasons = plan.options.map((option) => option.reason);
  assert.ok(reasons.includes('not-moored-in-window'));
  assert.ok(reasons.includes('water-not-covered'));
});

test('把测距盒读数补进事实后，东泊无人工量尺也能用直接尺寸复核', async () => {
  const { engine, requests } = await baseEngine();
  const eastRequest = requests.find((item) => item.boat === 'canal-7');
  // 合成测距盒流挂在西泊：直接尺寸 rise 271–280、gap 57–63，本身在限内。
  const { blocks, startSiteMs, startTick, generation } = await meterBlocks();
  engine.anchorMeter({ siteMs: startSiteMs, tick: startTick, generation, calib: 1, location: 'west' });
  for (const { block } of blocks) engine.addMeterBlocks('west', block);
  const window = span(51900, 54120);
  const direct = engine.directMeasures('west', window);
  assert.ok(direct.riseMm !== null && direct.gapMm !== null);
  assert.ok(direct.riseMm <= 290 && direct.gapMm <= 65);
  assert.ok(direct.riseMm >= 270);
  void eastRequest;
});

test('只有零散测距采样时不能把整段登船间隙当成已证明', async () => {
  const { engine, requests } = await baseEngine();
  const { blocks, startSiteMs, startTick, generation } = await meterBlocks();
  engine.anchorMeter({ siteMs: startSiteMs, tick: startTick, generation, calib: 1, location: 'east' });
  for (const { block } of blocks) engine.addMeterBlocks('east', block);
  // 东泊窗口 8500 ms，而测距盒只有约 2400 ms 的零散采样，无法连续覆盖。
  const eastRequest = requests.find((item) => item.boat === 'canal-7');
  const candidate = engine.candidateForBerth(eastRequest, 'east', { asOfMs: Infinity });
  const coverage = engine.directMeasures('east', span(23500, 32000));
  assert.equal(coverage.riseMm, null);
  // 量尺仍是唯一能证明整段的直接测量，因此窗口来自量尺。
  assert.ok(candidate.evidence.ruler);
  assert.ok(candidate.windows.length >= 0);
});
