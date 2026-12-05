import assert from 'node:assert/strict';
import test from 'node:test';
import { span, intersection, subtract, merge, cleave, fullyCovered, containsPoint, lengthMs } from '../lib/intervals.mjs';

test('时段按前闭后开处理，端点相接不算重叠', () => {
  assert.equal(intersection(span(0, 10), span(10, 20)), null);
  assert.equal(intersection(span(0, 10), span(9, 11)).startMs, 9);
  assert.equal(containsPoint(span(0, 10), 0), true);
  assert.equal(containsPoint(span(0, 10), 10), false);
});

test('并集与差集把支撑证据切分且不把重叠重复计算', () => {
  const merged = merge([span(0, 5), span(3, 9), span(9, 12)]);
  assert.deepEqual(merged, [{ startMs: 0, endMs: 12, label: '' }]);
  const pieces = subtract(span(0, 20), span(5, 8));
  assert.deepEqual(pieces.map((piece) => [piece.startMs, piece.endMs]), [[0, 5], [8, 20]]);
  const { covered, uncovered, complete } = cleave(span(0, 10), [span(2, 4), span(4, 6), span(7, 9)]);
  assert.deepEqual(covered.map((piece) => [piece.startMs, piece.endMs]), [[2, 6], [7, 9]]);
  assert.deepEqual(uncovered.map((piece) => [piece.startMs, piece.endMs]), [[0, 2], [6, 7], [9, 10]]);
  assert.equal(complete, false);
  assert.equal(fullyCovered([span(0, 4), span(4, 10)], span(0, 10)), true);
  assert.equal(lengthMs(span(0, 10)), 10);
});
