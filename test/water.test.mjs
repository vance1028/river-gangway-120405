import assert from 'node:assert/strict';
import test from 'node:test';
import { WaterLedger, datumFor, DEFAULT_SURGE } from '../lib/water.mjs';
import { span } from '../lib/intervals.mjs';
import { loadJson } from '../fixtures/support.mjs';

const contract = await loadJson('contract.json');

test('潮位计回零后按 datum 还原到同一岸侧基准', () => {
  const water = new WaterLedger(contract);
  water.add({ epoch: 'epoch-1', readingMm: 1002, intervalMs: [10000, 17000], datumWell: 'R' });
  water.add({ epoch: 'epoch-2', readingMm: 711, intervalMs: [17000, 25000], datumWell: 'R' });
  const [first, second] = water.samples;
  assert.equal(first.valueMm, 1002);
  assert.equal(second.valueMm, 711 + 350);
  assert.equal(water.epochChanges.length, 1);
  assert.match(water.epochChanges[0].text, /回零/);
});

test('同一时刻有重叠读数时给出可能取值区间，而不是捏造单值', () => {
  const water = new WaterLedger(contract);
  water.add({ epoch: 'epoch-1', readingMm: 1000, intervalMs: [0, 10000] });
  water.add({ epoch: 'epoch-1', readingMm: 1010, intervalMs: [8000, 20000] });
  const at9000 = water.possibleAt(9000);
  assert.equal(at9000.covered, true);
  assert.deepEqual(at9000.values.sort((a, b) => a - b), [1000, 1010]);
  assert.equal(water.possibleAt(25000).covered, false);
});

test('短时且明显偏离相邻读数的段记为浪涌，保留给值班员但不改写覆盖', () => {
  const water = new WaterLedger(contract);
  water.add({ epoch: 'epoch-1', readingMm: 1000, intervalMs: [0, 20000] });
  water.add({ epoch: 'epoch-1', readingMm: 1075, intervalMs: [5000, 6500] });
  water.add({ epoch: 'epoch-1', readingMm: 1004, intervalMs: [20000, 40000] });
  const surge = water.surges();
  assert.equal(surge.length, 1);
  assert.equal(surge[0].deviationMm, 75);
  assert.ok(water.notes.some((note) => note.kind === 'surge'));
  // 覆盖仍然连续：浪涌是读数的一部分，不是观测缺口。
  const coverage = water.coverage(span(4000, 21000));
  assert.equal(coverage.covered.length, 1);
  assert.deepEqual(coverage.covered[0], { startMs: 4000, endMs: 21000, label: '' });
});

test('量尺延长适用时用水位边界截短，超界部分单独留下', () => {
  const water = new WaterLedger(contract);
  water.add({ epoch: 'epoch-1', readingMm: 1000, intervalMs: [0, 10000] });
  water.add({ epoch: 'epoch-1', readingMm: 1040, intervalMs: [10000, 20000] });
  const admissible = water.admissible(0, 20000, 1000, 30);
  assert.deepEqual(admissible.spans.map((piece) => [piece.startMs, piece.endMs]), [[0, 10000]]);
  assert.equal(admissible.rejected.length, 1);
  assert.equal(admissible.rejected[0].valueMm, 1040);
});

test('datumWell 在缺失 epoch 时仍按水基准解释', () => {
  assert.equal(datumFor(contract, { datumWell: 'R', epoch: 'epoch-2' }), 350);
  assert.equal(datumFor(contract, { datumWell: 'epoch-1' }), 0);
});
