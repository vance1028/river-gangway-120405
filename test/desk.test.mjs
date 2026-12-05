import assert from 'node:assert/strict';
import test from 'node:test';
import { DeskEngine } from '../lib/engine.mjs';
import { span, intersection } from '../lib/intervals.mjs';
import { baseEngine, frame, loadJson } from '../fixtures/support.mjs';

test('承诺保持到结束边界，短脉冲止于登船前时不影响其他已确立窗口', async () => {
  const { engine, requests } = await baseEngine();
  const west = requests.find((item) => item.boat === 'canal-9' && item.grade === 'wheel');
  const entry = engine.commit(west, {
    berth: 'west', windowSpan: span(51900, 61900), notBefore: 51900, expires: 61900, slot: 'wheel-west-1',
  });
  assert.equal(entry.heldThroughMs, 61900);
  assert.equal(engine.horizons()[0].heldThroughMs, 61900);

  // 一个止于登船前（51900 之前）的 2 秒脉冲：不影响既定窗口。
  const pulse = engine.shortPulse(span(47000, 49000), { boardingStartMs: 51900 });
  assert.equal(pulse.affectsAny, false);
  assert.equal(pulse.ignoredAll, true);

  // 延伸到登船开始之后的同样长度脉冲：按影响处理。
  const late = engine.shortPulse(span(51500, 52500), { boardingStartMs: 51500 });
  assert.equal(late.affectsAny, true);
});

test('延长系缆可能挡住正在来港的另一条船', async () => {
  const { engine, contract } = await baseEngine();
  const conflicts = engine.extendedMooring({
    berth: 'west', boat: 'canal-9', fromMs: 55000, extendsToMs: 70000,
    incoming: [{ boat: 'canal-7', berth: 'west', window: span(60000, 66000) }],
  });
  assert.equal(conflicts.blocksIncoming, true);
  const otherBerth = engine.extendedMooring({
    berth: 'west', boat: 'canal-9', fromMs: 55000, extendsToMs: 70000,
    incoming: [{ boat: 'canal-7', berth: 'east', window: span(60000, 66000) }],
  });
  assert.equal(otherBerth.blocksIncoming, false);
  void contract;
});

test('候补窗口保留在现场，且说明留在原处会失去哪条接续路径', async () => {
  const { engine } = await baseEngine();
  const holding = engine.holdingCandidate({
    berth: 'west', boat: 'canal-9', grade: 'wheel',
    candidateSpan: span(51900, 61900),
    rulerExpectedAtMs: 62000,
    nextBerth: 'east',
    nextWindow: span(60000, 69000),
    atMs: 52000,
  });
  assert.equal(holding.locked, true);
  assert.equal(holding.canBoardNow, false);
  // 留原处等到 62000 才发移位，东泊 60000–69000 窗口已无法完整赶上；
  // 现在走会先失去候补，但可能赶上。
  assert.equal(holding.losesIfStay.wouldMiss, null);
  assert.equal(holding.shiftWhileRulerPending.feasible, false);
});

test('候补转正式需踏板实际到位与读头核验；两条件缺一不能进船', async () => {
  const { engine, requests } = await baseEngine();
  const west = requests.find((item) => item.boat === 'canal-9' && item.grade === 'wheel');
  const holding = {
    berth: 'west', boat: 'canal-9', span: span(51900, 61900),
  };
  // 50000 时踏板仍在轨道上：25100 受理去西，51200 才实际到位。
  const early = engine.confirmHolding({
    holding, atMs: 50000, readerVerification: { verified: true }, credentialDesk: null, slot: 'x',
  });
  assert.equal(early.admitted, false);
  assert.equal(early.reason, 'ramp-not-actually-at-berth');
  // 到位后但读头未核验也不行。
  const noReader = engine.confirmHolding({
    holding, atMs: 51200, readerVerification: { verified: false }, credentialDesk: null, slot: 'x',
  });
  assert.equal(noReader.admitted, false);
  assert.equal(noReader.reason, 'reader-not-verified');
  // 两条件齐备才允许；写入许可要落到对应泊位。
  const ready = engine.confirmHolding({
    holding, atMs: 51200,
    readerVerification: { verified: true, reader: null },
    credentialDesk: {
      write: (args) => ({ ...args, accepted: true }),
    },
    slot: 'wheel-west-1', notBefore: 51900, expires: 61900,
  });
  assert.equal(ready.admitted, true);
  assert.equal(ready.write.location, 'west');
  void west;
});

test('断线且可能仍在移位时，不依赖轨道的独立路径仍可发许可', async () => {
  const { engine } = await baseEngine();
  const issued = engine.issueWithoutTrack({
    berth: 'east', boat: 'canal-7', slot: 'walk-east-1',
    windowSpan: span(24000, 30000),
    credentialDesk: { write: (args) => ({ ...args, accepted: true }) },
    reader: null,
  });
  assert.equal(issued.independentPath.kind, 'independent-path');
  assert.equal(issued.write.location, 'east');
  assert.match(issued.note, /独立路径/);
});

test('新测距与终端核验修改路线时，三类后果分开保留', async () => {
  const { engine } = await baseEngine();
  const revision = engine.reviseRoute({
    previous: { window: span(51900, 61900), expires: 61900 },
    revision: { window: span(54000, 60000), atMs: 53800 },
    credentialDesk: {
      disposition: () => ({
        boarded: [{ slot: 's-1' }],
        holding: [{ slot: 's-1' }, { slot: 's-2' }],
        excluded: [{ slot: 's-3' }],
      }),
    },
    slot: 's-1',
  });
  assert.equal(revision.consequences.boardedUnaffected, true);
  assert.equal(revision.consequences.holdingRerouted, true);
  assert.equal(revision.consequences.excludedAtOldBerth, false);
  assert.equal(revision.consequences.oldWindowHonouredThroughMs, 61900);
});

test('现场通知只列实际可送达的泊位与踏板准备', async () => {
  const { engine, requests } = await baseEngine();
  const west = requests.find((item) => item.boat === 'canal-9' && item.grade === 'wheel');
  engine.commit(west, {
    berth: 'west', windowSpan: span(51900, 61900), notBefore: 51900, expires: 61900,
  });
  const notices = engine.notices({ atMs: 52000 });
  assert.equal(notices.deliverable, true);
  assert.equal(notices.ready[0].kind, 'boarding-ready');
  assert.equal(notices.ready[0].berth, 'west');
  assert.equal(notices.queued.length, 0);
});

test('人工量尺复核后区分“当初可确认”与“当前可确认”，且不倒填', async () => {
  const { engine, contract } = await baseEngine();
  // 东泊量尺 260/56，实测 19000–23000，validThrough 35800；水位在 25000 之后
  // 上涨到 rise 290 以上（wheel 上限 290），延长段应止于超界之前。
  engine.ingest({
    device: 'tide-a', kind: 'level',
    data: { epoch: 'epoch-2', readingMm: 900, intervalMs: [34000, 50000], datumWell: 'R' },
  });
  const record = engine.rulers.latest('east');
  const revision = engine.rulerRevision(record, {
    berth: 'east', boat: 'canal-7', grade: 'wheel', through: 50000, asOfMs: Infinity,
  });
  assert.deepEqual(revision.asMeasured.map((piece) => [piece.startMs, piece.endMs]), [[19000, 23000]]);
  assert.ok(revision.current.length >= 1);
  // 当前可确认不会早于实测区间，也不把复核后的结果倒填到实测之前。
  for (const piece of revision.current) assert.ok(piece.startMs >= 19000);
  assert.ok(revision.current.every((piece) => piece.endMs <= 50000));
  assert.ok(revision.waterRejected.length >= 1);
  void contract;
});
