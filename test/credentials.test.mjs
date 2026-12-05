import assert from 'node:assert/strict';
import test from 'node:test';
import { CredentialDesk, ReaderClient } from '../lib/credentials.mjs';
import { credentialReader } from '../tools/credential-reader.mjs';
import { once } from 'node:events';
import { loadJson } from '../fixtures/support.mjs';

const config = await loadJson('reader.json');

async function withReader(fn) {
  const device = credentialReader(config);
  await once(device.server, 'listening');
  const reader = new ReaderClient('127.0.0.1', device.server.address().port);
  try {
    return await fn({ device, reader });
  } finally {
    reader.close();
    device.close();
  }
}

test('许可写到指定泊位读头；scan 进入后按已上船，未 scan 仍候船', { timeout: 5000 }, async () => {
  await withReader(async ({ device, reader }) => {
    device.control('clock 52000');
    const desk = new CredentialDesk({ bootByLocation: { west: 1, east: 1 } });
    const entry = await desk.write({
      reader, slot: 'wheel-west-1', location: 'west', notBefore: 51900, expires: 61900,
    });
    assert.ok(entry.storeResult === 'stored' || entry.storeResult === 'already-stored');
    let disposition = desk.disposition();
    assert.equal(disposition.holding.length, 1);
    assert.equal(disposition.boarded.length, 0);

    device.control('clock 53000');
    const scan = await desk.scan({ reader: reader, slot: 'wheel-west-1', location: 'west', version: 1 });
    assert.equal(scan.result, 'entered');
    disposition = desk.disposition();
    assert.equal(disposition.boarded.length, 1);
    assert.equal(disposition.holding.length, 0);

    // 走到另一个泊位读头不算本泊位核验。
    const wrongLocation = await reader.scan({ slot: 'wheel-west-1', version: 1, location: 'east' });
    assert.equal(wrongLocation.result, 'outside-window');
  });
});

test('撤下后凭据明确排除；超期也排除，与候船/已上船区分', { timeout: 5000 }, async () => {
  await withReader(async ({ device, reader }) => {
    const desk = new CredentialDesk({ bootByLocation: { west: 1, east: 1 } });
    await desk.write({ reader, slot: 'wheel-west-2', location: 'west', notBefore: 51900, expires: 61900 });
    device.control('clock 60000');
    const cancelled = await desk.withdraw({ reader, slot: 'wheel-west-2', location: 'west', version: 1 });
    assert.equal(cancelled.result, 'cancelled');
    assert.equal(desk.disposition().excluded.length, 1);

    await desk.write({ reader, slot: 'wheel-west-3', location: 'west', notBefore: 51900, expires: 62000 });
    device.control('clock 61900');
    const lastMoment = await desk.scan({ reader, slot: 'wheel-west-3', location: 'west', version: 1 });
    assert.equal(lastMoment.result, 'entered');
    await desk.write({ reader, slot: 'wheel-west-6', location: 'west', notBefore: 61900, expires: 62900 });
    device.control('clock 62500');
    const live = await desk.scan({ reader, slot: 'wheel-west-6', location: 'west', version: 1 });
    assert.equal(live.result, 'entered');
    // 到期时刻过后，读头把凭据清掉；旧凭据按“不能再走这一泊位”处理。
    device.control('clock 62900');
    const expiredScan = await desk.scan({ reader, slot: 'wheel-west-6', location: 'west', version: 1 });
    assert.equal(expiredScan.result, 'not-found');
    const disposition = desk.disposition();
    assert.equal(disposition.excluded.length, 1);
    assert.equal(disposition.boarded.length, 2);
  });
});

test('离线读头仍执行扫描并留证据；重连后可查见证', { timeout: 5000 }, async () => {
  await withReader(async ({ device, reader }) => {
    const desk = new CredentialDesk({ bootByLocation: { west: 1 }});
    await desk.write({ reader, slot: 'wheel-west-4', location: 'west', notBefore: 51900, expires: 61900 });
    device.control('clock 53000');
    device.control('offline');
    assert.equal((await desk.scan({ reader, slot: 'wheel-west-4', location: 'west', version: 1 })).result, 'entered');
    device.control('online');
    const audit = await reader.audit(1);
    assert.deepEqual(audit.events.map((event) => event.action), ['entered']);
  });
});

test('重启清空读头后，先前凭据不能再被本泊位核验', { timeout: 5000 }, async () => {
  await withReader(async ({ device, reader }) => {
    const desk = new CredentialDesk({ bootByLocation: { west: 1 }});
    await desk.write({ reader, slot: 'wheel-west-5', location: 'west', notBefore: 51900, expires: 61900 });
    device.control('clock 53000');
    await desk.scan({ reader, slot: 'wheel-west-5', location: 'west', version: 1 });
    device.control('restart');
    // 重启销毁连接；重新建立连接后读头已清空，旧凭据不能再被核验。
    reader.close();
    await reader.connect();
    const after = await reader.scan({ slot: 'wheel-west-5', version: 1, location: 'west' });
    assert.equal(after.result, 'not-found');
    const state = await reader.state();
    assert.equal(state.boot, 2);
    assert.equal(state.slots.length, 0);
  });
});
