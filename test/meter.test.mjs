import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeBlocks, encodeBlock, signedTickDelta, tickToSite, siteToTick,
  correctRow, CALIBRATION_CORRECTION, MeterSession,
} from '../lib/meter.mjs';
import { baseEngine, meterBlocks, loadJson } from '../fixtures/support.mjs';

const anchor = { siteMs: 51000, tick: 4294967100, uncertaintyMs: 110 };

test('块头按大端解析，32 位 tick 跨回绕仍是同一台仪表', () => {
  const rows = [[100, 50, 200], [101, 51, 201]];
  const block = encodeBlock({ generation: 8, calib: 1, number: 1, tick: 4294967000, tickStepMs: 240, rows });
  const { records, errors } = decodeBlocks(block);
  assert.equal(errors.length, 0);
  assert.equal(records[0].header.length, block.length - 2);
  assert.equal(records[0].header.generation, 8);
  assert.deepEqual(records[0].rows, rows);
  assert.deepEqual(records[0].sampleTicks, [4294967000, (4294967000 + 240) % 2 ** 32]);
  // 回绕后的第二点只比第一点晚 240 ms，而不是负值或位差。
  assert.equal(signedTickDelta(4294967100, 44), 240);
  assert.equal(tickToSite(anchor, 44), 51240);
  assert.equal(siteToTick(anchor, 51240), 44);
});

test('多块同时返回时按帧体长逐条切开，截断只记录错误不误读后续', () => {
  const a = encodeBlock({ generation: 8, calib: 1, number: 1, tick: 100, tickStepMs: 240, rows: [[1, 2, 3]] });
  const b = encodeBlock({ generation: 8, calib: 2, number: 2, tick: 340, tickStepMs: 240, rows: [[4, 5, 6], [7, 8, 9]] });
  const { records } = decodeBlocks(Buffer.concat([a, b]));
  assert.equal(records.length, 2);
  assert.equal(records[1].header.points, 2);
  const truncated = Buffer.concat([a, b.subarray(0, b.length - 3)]);
  const bad = decodeBlocks(truncated);
  assert.equal(bad.records.length, 1);
  assert.equal(bad.errors[0].reason, 'truncated-body');
});

test('校准 2 的补偿让读数回到与量尺同一标尺', () => {
  const raw = [1000, 60, 260];
  const corrected = correctRow(raw, 2);
  assert.deepEqual(corrected, [988, 64, 267]);
  assert.deepEqual(correctRow([-1, 60, 260], 2), [-1, 64, 267]);
  assert.deepEqual(CALIBRATION_CORRECTION[1], [0, 0, 0]);
});

test('回放现场采样流：回绕、空档、校准变化都被解释，且量尺读数核对得上', async () => {
  const { engine } = await baseEngine();
  const { blocks, startSiteMs, startTick, generation } = await meterBlocks();
  engine.anchorMeter({ siteMs: startSiteMs, tick: startTick, generation, calib: 1, location: 'west' });
  for (const { block } of blocks) engine.addMeterBlocks('west', block);
  const session = [...engine.meters.values()][0];

  assert.equal(session.generation, generation);
  assert.equal(session.calibration, 2);
  const kinds = session.notes.map((note) => note.kind);
  assert.ok(kinds.includes('tick-wrap'));
  assert.ok(kinds.includes('observation-gap'));
  assert.ok(kinds.includes('calibration-change'));

  // 校准 2 之后的相邻读数与校准 1 末尾一致，说明校准变化只是换算，不是物理变化。
  const before = [...session.samples].reverse().find((sample) => sample.calib === 1);
  const after = session.samples.find((sample) => sample.calib === 2);
  assert.ok(Math.abs(before.gapMm - after.gapMm) <= 5);
  assert.ok(Math.abs(before.riseMm - after.riseMm) <= 10);
  // 与西泊量尺 rise 273 / gap 58 对齐。
  assert.ok(Math.abs(after.riseMm - 273) <= 5);
  assert.ok(Math.abs(after.gapMm - 58) <= 5);
});

test('测点空档会切断连续间隙的覆盖', async () => {
  const { engine } = await baseEngine();
  const { blocks, startSiteMs, startTick, generation } = await meterBlocks();
  engine.anchorMeter({ siteMs: startSiteMs, tick: startTick, generation, calib: 1, location: 'west' });
  for (const { block } of blocks) engine.addMeterBlocks('west', block);
  const session = [...engine.meters.values()][0];
  const spans = session.gapCoverageSpans();
  // 空档处在第一块与第二块之间（约 51000+960 到 52440）。
  const gapNote = session.notes.find((note) => note.kind === 'observation-gap');
  assert.ok(gapNote);
  const coveredAcrossGap = spans.some((piece) => piece.startMs <= gapNote.fromMs && piece.endMs >= gapNote.toMs);
  assert.equal(coveredAcrossGap, false);
});

test('重启把代次与记录号归零后不能与旧流拼接', async () => {
  const { engine } = await baseEngine();
  const first = encodeBlock({ generation: 8, calib: 1, number: 7, tick: 100, tickStepMs: 240, rows: [[1, 2, 3]] });
  const restarted = encodeBlock({ generation: 9, calib: 1, number: 1, tick: 0, tickStepMs: 240, rows: [[1, 2, 3]] });
  engine.anchorMeter({ siteMs: 40000, tick: 100, generation: 8, calib: 1, location: 'west' });
  engine.addMeterBlocks('west', first);
  engine.addMeterBlocks('west', restarted);
  const session = [...engine.meters.values()][0];
  assert.equal(session.samples.length, 2);
  assert.ok(session.notes.some((note) => note.kind === 'generation-change'));
  assert.notEqual(session.samples[0].generation, session.samples[1].generation);
});
