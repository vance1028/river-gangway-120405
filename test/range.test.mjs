import assert from 'node:assert/strict';
import test from 'node:test';
import { MoorLedger } from '../lib/mooring.mjs';
import { RangeLedger, ECHO } from '../lib/range.mjs';
import { SiteClock } from '../lib/clock.mjs';
import { WaterLedger } from '../lib/water.mjs';
import { RulerLedger } from '../lib/ruler.mjs';
import { frame, loadJson } from '../fixtures/support.mjs';

const contract = await loadJson('contract.json');
const clock = new SiteClock(contract.clockSkewMs);

test('无锁缆事实时单帧回波不能确认靠岸', () => {
  const mooring = new MoorLedger(clock);
  const ranges = new RangeLedger(clock);
  const e = ranges.add(frame('shore-e', 'range', { berth: 'east', rangeMm: 58, targetHint: 'moving', tickMs: 8000 }), { siteMs: 8000 });
  assert.equal(e.echo, ECHO.INBOUND);
  assert.equal(e.confirmed, false);
  const later = ranges.add(frame('shore-e', 'range', { berth: 'east', rangeMm: 55, targetHint: 'moored', tickMs: 11200 }), {
    siteMs: 11200, mooring,
  });
  assert.equal(later.echo, ECHO.UNCONFIRMED ?? later.echo);
  assert.equal(later.confirmed, false);
});

test('锁缆成立且回波与量尺间隙一致才确认为本班船', () => {
  const mooring = new MoorLedger(clock);
  const rulers = new RulerLedger(contract);
  const ranges = new RangeLedger(clock);
  mooring.add(frame('shore-e', 'moor', { berth: 'east', boat: 'canal-7', locked: true, tickMs: 11020, draftMm: 1110 }), { siteMs: 11020 });
  const ruler = rulers.add({
    device: 'east-duty', kind: 'ruler',
    data: { berth: 'east', riseMm: 260, gapMm: 56, intervalMs: [19000, 23000], receivedMs: 26000, validThroughMs: 35800 },
  });
  const hit = ranges.add(frame('shore-e', 'range', { berth: 'east', rangeMm: 58, targetHint: 'moored', tickMs: 20000 }), {
    siteMs: 20000, mooring, ruler: rulers,
  });
  assert.equal(hit.echo, ECHO.MOORED);
  assert.equal(hit.confirmed, true);
  assert.equal(hit.paired.lockedBoat, 'canal-7');
  assert.ok(hit.paired.rulerGapMm === 56);
});

test('锁缆但间隙与量尺不一致时只能列为待确认，不能凭锁缆定性', () => {
  const mooring = new MoorLedger(clock);
  const rulers = new RulerLedger(contract);
  const ranges = new RangeLedger(clock);
  mooring.add(frame('shore-e', 'moor', { berth: 'east', boat: 'canal-7', locked: true, tickMs: 11020 }), { siteMs: 11020 });
  const ruler = rulers.add({
    device: 'east-duty', kind: 'ruler',
    data: { berth: 'east', riseMm: 260, gapMm: 56, intervalMs: [19000, 23000], receivedMs: 26000, validThroughMs: 35800 },
  });
  void ruler;
  const miss = ranges.add(frame('shore-e', 'range', { berth: 'east', rangeMm: 140, targetHint: 'moored', tickMs: 20000 }), {
    siteMs: 20000, mooring, ruler: rulers,
  });
  assert.equal(miss.echo, ECHO.UNCONFIRMED);
  assert.equal(miss.confirmed, false);
  assert.equal(miss.reason, 'locked-but-gap-disagrees');
});

test('航道来船被标为 moving 时即使有锁缆也不是本班', () => {
  const mooring = new MoorLedger(clock);
  const ranges = new RangeLedger(clock);
  mooring.add(frame('shore-e', 'moor', { berth: 'east', boat: 'canal-7', locked: true, tickMs: 11020 }), { siteMs: 11020 });
  const inbound = ranges.add(frame('shore-e', 'range', { berth: 'east', rangeMm: 58, targetHint: 'moving', tickMs: 12000 }), {
    siteMs: 12000, mooring,
  });
  assert.equal(inbound.echo, ECHO.INBOUND);
});

test('系缆打开后，之前锁缆不再支撑本班船的有效时段', () => {
  const mooring = new MoorLedger(clock);
  mooring.add(frame('shore-e', 'moor', { berth: 'east', boat: 'canal-7', locked: false, tickMs: 8240 }), { siteMs: 8240 });
  mooring.add(frame('shore-e', 'moor', { berth: 'east', boat: 'canal-7', locked: true, tickMs: 11020 }), { siteMs: 11020 });
  assert.equal(mooring.lockAt('east', 'canal-7', 9000), null);
  assert.equal(mooring.lockAt('east', 'canal-7', 11020).locked, true);
  assert.deepEqual(mooring.lockedSpans('east', 'canal-7', 20000).map((piece) => [piece.startMs, piece.endMs]), [[11020, 20000]]);
});

test('另一条船的新系缆会结束先前本班船的有效时段', () => {
  const mooring = new MoorLedger(clock);
  mooring.add(frame('shore-w', 'moor', { berth: 'west', boat: 'canal-9', locked: true, tickMs: 27800 }), { siteMs: 27800 });
  mooring.add(frame('shore-w', 'moor', { berth: 'west', boat: 'canal-7', locked: true, tickMs: 40000 }), { siteMs: 40000 });
  assert.equal(mooring.lockAt('west', 'canal-9', 45000), null);
  assert.equal(mooring.lockAt('west', 'canal-7', 45000).locked, true);
});
