import assert from 'node:assert/strict';
import test from 'node:test';
import { RulerLedger } from '../lib/ruler.mjs';
import { WaterLedger } from '../lib/water.mjs';
import { span } from '../lib/intervals.mjs';
import { loadJson } from '../fixtures/support.mjs';

const contract = await loadJson('contract.json');
const wheel = { maxRiseMm: 290, maxGapMm: 65 };

test('量尺只在实测区间与延长边界内适用，水位超界就停止延长', () => {
  const water = new WaterLedger(contract);
  water.add({ epoch: 'epoch-2', readingMm: 744, intervalMs: [51000, 69000] });
  water.add({ epoch: 'epoch-2', readingMm: 760, intervalMs: [69000, 80000] });
  const rulers = new RulerLedger(contract);
  const record = rulers.add({
    device: 'west-duty', kind: 'ruler',
    data: {
      berth: 'west', riseMm: 273, gapMm: 58,
      intervalMs: [51600, 55100], receivedMs: 51700, validThroughMs: 68500,
    },
  });
  assert.equal(record.riseMm, 273);
  const result = rulers.applicable(record, {
    water, grade: wheel,
    isStillMoored: () => true,
  });
  assert.deepEqual(result.spans.map((piece) => [piece.startMs, piece.endMs]), [[51600, 68500]]);
  // 第二次读数 760 比基准 744 高 16，但仍在 744+17 的边界内（273+17<=290）。
  assert.equal(result.waterSlackMm, 17);
  assert.equal(result.limitedBy, null);
});

test('量尺的明确 validThrough 到期后不再外推', () => {
  const water = new WaterLedger(contract);
  water.add({ epoch: 'epoch-1', readingMm: 1000, intervalMs: [0, 90000] });
  const rulers = new RulerLedger(contract);
  const record = rulers.add({
    device: 'duty', kind: 'ruler',
    data: { berth: 'east', riseMm: 260, gapMm: 56, intervalMs: [10000, 14000], receivedMs: 14000, validThroughMs: 30000 },
  });
  const result = rulers.applicable(record, { water, grade: wheel, isStillMoored: () => true });
  assert.equal(result.spans[0].endMs, 30000);
  assert.equal(result.spans[0].startMs, 10000);
});

test('延迟录入的量尺不能倒填到接收前的窗口', () => {
  const rulers = new RulerLedger(contract);
  const record = rulers.add({
    device: 'duty', kind: 'ruler',
    data: { berth: 'east', riseMm: 260, gapMm: 56, intervalMs: [19000, 23000], receivedMs: 26000, validThroughMs: 35800 },
  });
  assert.equal(record.measured.startMs, 19000);
  assert.equal(record.receivedMs, 26000);
  // latest 在接收前返回 null，避免把证据倒填给已经办成的窗口。
  assert.equal(rulers.latest('east', { asOfMs: 20000 }), null);
  assert.ok(rulers.latest('east', { asOfMs: 26000 }));
});

test('水位超出评估界限时，延长段被截短并标出超界原因', () => {
  const water = new WaterLedger(contract);
  water.add({ epoch: 'epoch-1', readingMm: 1000, intervalMs: [0, 20000] });
  water.add({ epoch: 'epoch-1', readingMm: 1035, intervalMs: [20000, 40000] });
  const rulers = new RulerLedger(contract);
  const record = rulers.add({
    device: 'duty', kind: 'ruler',
    data: { berth: 'east', riseMm: 260, gapMm: 56, intervalMs: [5000, 12000], receivedMs: 12000, validThroughMs: 30000 },
  });
  const result = rulers.applicable(record, { water, grade: wheel, isStillMoored: () => true });
  assert.deepEqual(result.spans.map((piece) => [piece.startMs, piece.endMs]), [[5000, 20000]]);
  assert.equal(result.waterRejected.length, 1);
  assert.equal(result.limitedBy, 'water-outside-bounds');
});
