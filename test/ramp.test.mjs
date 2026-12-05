import assert from 'node:assert/strict';
import test from 'node:test';
import { RampLedger } from '../lib/ramp.mjs';
import { frame, loadJson } from '../fixtures/support.mjs';

const contract = await loadJson('contract.json');
const actuator = await loadJson('actuator.json');

test('受理移位只说明已收下，轨道要到位并完成定位确证才可用', () => {
  const ramp = new RampLedger(contract, { actuator });
  ramp.add(frame('gangway', 'ramp', { end: 'east', locked: true, tickMs: 12200 }), { siteMs: 12200 });
  ramp.add(frame('gangway', 'ramp', { end: 'track', locked: false, acceptedMove: 'west', tickMs: 25100 }), { siteMs: 25100 });
  const atAccept = ramp.stateAt(26000);
  assert.equal(atAccept.location, 'track');
  assert.equal(atAccept.locked, false);
  const plan = ramp.planMove('west', 26000);
  assert.equal(plan.inMotionToTarget, true);
  assert.ok(plan.serviceFromMs >= 25100 + 27000 + 4200);
  assert.equal(ramp.verifiedLockAt('west', 26000), null);
});

test('实收移位后不能途改（资料 canRetargetInMotion=false），须等到位', () => {
  const ramp = new RampLedger(contract, { actuator });
  ramp.add(frame('gangway', 'ramp', { end: 'track', locked: false, acceptedMove: 'west', tickMs: 25100 }), { siteMs: 25100 });
  const retarget = ramp.planMove('east', 30000);
  assert.equal(retarget.feasible, true);
  assert.equal(retarget.alreadyThere, false);
  assert.equal(retarget.blockedBy, 'moving-to-west');
  assert.equal(retarget.commandAtMs, 25100 + 27000 + 4200);
  assert.ok(retarget.serviceFromMs > 30000);
});

test('到位锁定事件把服务时刻钉在实际时刻，而不是预算上限', () => {
  const ramp = new RampLedger(contract, { actuator });
  ramp.add(frame('gangway', 'ramp', { end: 'track', locked: false, acceptedMove: 'west', tickMs: 25100 }), { siteMs: 25100 });
  ramp.add(frame('gangway', 'ramp', { end: 'west', locked: true, tickMs: 51200 }), { siteMs: 51200 });
  assert.equal(ramp.verifiedLockAt('west', 52000), 51200);
  const plan = ramp.planMove('west', 51300);
  assert.equal(plan.alreadyThere, true);
  assert.equal(plan.serviceFromMs, 51300);
});

test('真实移动结束前定位变化不生效：事件到达前看不到新泊位，也回不去旧泊位', () => {
  const ramp = new RampLedger(contract, { actuator });
  ramp.add(frame('gangway', 'ramp', { end: 'east', locked: true, tickMs: 12200 }), { siteMs: 12200 });
  const accept = frame('gangway', 'ramp', { end: 'track', locked: false, acceptedMove: 'west', tickMs: 25100 });
  ramp.add(accept, { siteMs: 25100 });
  assert.equal(ramp.verifiedLockAt('east', 20000), 12200);
  assert.equal(ramp.verifiedLockAt('west', 50000), null);
  assert.equal(ramp.verifiedLockAt('east', 50000), null);
});

test('某泊位在窗口内被移走的时段不再算作可通行', () => {
  const ramp = new RampLedger(contract, { actuator });
  ramp.add(frame('gangway', 'ramp', { end: 'east', locked: true, tickMs: 12200 }), { siteMs: 12200 });
  ramp.add(frame('gangway', 'ramp', { end: 'track', locked: false, acceptedMove: 'west', tickMs: 25100 }), { siteMs: 25100 });
  ramp.add(frame('gangway', 'ramp', { end: 'west', locked: true, tickMs: 51200 }), { siteMs: 51200 });
  const spans = ramp.serviceSpans('east', { fromMs: 0, toMs: 70000 });
  assert.deepEqual(spans.map((piece) => [piece.startMs, piece.endMs]), [[0, 25100]]);
});
