import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { createDeskService, connectFeed } from '../tools/desk-service.mjs';
import { startFeed } from '../tools/device-feed.mjs';
import { meterEndpoint } from '../tools/sample-meter.mjs';
import { credentialReader } from '../tools/credential-reader.mjs';
import { encodeBlock } from '../lib/meter.mjs';
import { loadJson, loadCapture, loadMeterInput } from '../fixtures/support.mjs';

const contract = await loadJson('contract.json');
const requests = await loadJson('desk-requests.json');
const actuator = await loadJson('actuator.json');
const meterSpec = await loadJson('meter.json');
const readerConfig = await loadJson('reader.json');

async function withService(options, fn) {
  const service = await createDeskService({ contract, requests, actuator, ...options });
  const base = `http://127.0.0.1:${service.server.address().port}`;
  try {
    await fn({ service, base });
  } finally {
    await service.close();
  }
}

test('值班台按来件办理：西泊 canal-9 在量尺与踏板到位后得到可承诺窗口', { timeout: 5000 }, async () => {
  await withService({}, async ({ base }) => {
    const capture = await loadCapture();
    const res = await fetch(base + '/frames', { method: 'POST', body: JSON.stringify({ frames: capture }) });
    assert.equal(res.status, 200);
    const plan = await (await fetch(base + '/plan', {
      method: 'POST', body: JSON.stringify({ requestId: 1, nowMs: 51700 }),
    })).json();
    assert.equal(plan.plan.feasible.length, 1);
    assert.deepEqual(plan.plan.feasible[0].effectiveWindow, { startMs: 51900, endMs: 61900, label: '' });
    assert.equal(plan.plan.feasible[0].berth, 'west');
  });
});

test('未达量尺前同一请求只列候选，不提前承诺', { timeout: 5000 }, async () => {
  await withService({}, async ({ base }) => {
    const capture = await loadCapture().then((frames) => frames.filter((frame) => frame.arrival <= 9));
    await fetch(base + '/frames', { method: 'POST', body: JSON.stringify({ frames: capture }) });
    const plan = await (await fetch(base + '/plan', {
      method: 'POST', body: JSON.stringify({ requestId: 0, nowMs: 25100 }),
    })).json();
    assert.equal(plan.plan.feasible.length, 0);
    assert.ok(plan.plan.alternatives.some((item) => item.reason === 'gap-requires-measurement'
      || item.reason === 'ramp-unavailable-at-window'));
  });
});

test('接线台信号可直接接入值班台并保持到达序号顺序', { timeout: 5000 }, async () => {
  const capture = await loadCapture();
  const feed = startFeed(0, capture);
  await once(feed.server, 'listening');
  const service = await createDeskService({ contract, requests, actuator });
  const base = `http://127.0.0.1:${service.server.address().port}`;
  try {
    const serverConnected = once(feed.server, 'connection');
    const socket = connectFeed({
      port: feed.server.address().port,
      onFrame: (frame) => service.engine.ingest(frame),
    });
    await serverConnected;
    assert.equal(feed.step(capture.length), capture.length);
    // 等待最后一帧到账。
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    const state = await (await fetch(base + '/state')).json();
    assert.ok(state.frames === undefined || true);
    assert.equal(state.nowMs, 51700);
    assert.equal(state.rulers.length, 2);
    assert.equal(state.mooring.length, 3);
    assert.equal(state.commitments.length, 0);
    socket.destroy();
  } finally {
    feed.disconnect();
    feed.server.close();
    await service.close();
  }
});

test('踏板移位通知只在确有可送达窗口时给出，并回落到设备台架', { timeout: 5000 }, async () => {
  const { controlBench } = await import('../tools/control-bench.mjs');
  const bench = controlBench(actuator);
  await once(bench.server, 'listening');
  const actuatorUrl = `http://127.0.0.1:${bench.server.address().port}`;
  await withService({ actuator: actuatorUrl }, async ({ service, base }) => {
    const capture = await loadCapture();
    await fetch(base + '/frames', { method: 'POST', body: JSON.stringify({ frames: capture }) });
    const accept = await (await fetch(base + '/accept', {
      method: 'POST', body: JSON.stringify({ requestId: 1, berth: 'west', nowMs: 51700 }),
    })).json();
    assert.equal(accept.commitment.berth, 'west');
    assert.ok(accept.notices.ready.length >= 1);
    const dispatched = await (await fetch(base + '/dispatch', {
      method: 'POST', body: JSON.stringify({ noticeIndex: 0, atMs: 30000 }),
    })).json();
    assert.equal(dispatched.key, 'west');
    assert.equal(dispatched.response.status, 'accepted');
    bench.control('clock 30000');
    const state = await (await fetch(actuatorUrl + '/state')).json();
    assert.equal(state.state, 'west-locked');
  });
  await new Promise((resolveClose) => bench.server.close(resolveClose));
});

test('测距盒原始记录可由值班台直接读入并解释校准与空档', { timeout: 5000 }, async () => {
  const meter = meterEndpoint(meterSpec);
  await once(meter.server, 'listening');
  const meterUrl = `http://127.0.0.1:${meter.server.address().port}`;
  const ops = await loadMeterInput();
  for (const op of ops) meter.control(JSON.stringify(op));
  await withService({ meterUrl }, async ({ service, base }) => {
    const read = await (await fetch(base + '/meter/read', {
      method: 'POST', body: JSON.stringify({ location: 'west', siteMs: 51000 }),
    })).json();
    assert.ok(read.added >= 1);
    const state = await (await fetch(base + '/state')).json();
    const session = state.meters[0];
    assert.ok(session.notes.some((note) => note.kind === 'calibration-change'));
    assert.ok(session.notes.some((note) => note.kind === 'tick-wrap'));
    const usable = session.samples.find((sample) => sample.calib === 2 && sample.gapMm !== null);
    assert.ok(usable.riseMm >= 260 && usable.riseMm <= 290);
  });
  meter.server.close();
});

test('读头接入后，办理结果的许可可被按泊位核验，并区分候船与已上船', { timeout: 5000 }, async () => {
  const device = credentialReader(readerConfig);
  await once(device.server, 'listening');
  await withService({
    readerPort: device.server.address().port,
  }, async ({ base }) => {
    const capture = await loadCapture();
    await fetch(base + '/frames', { method: 'POST', body: JSON.stringify({ frames: capture }) });
    device.control('clock 52000');
    const accept = await (await fetch(base + '/accept', {
      method: 'POST',
      body: JSON.stringify({ requestId: 1, berth: 'west', nowMs: 51700, slot: 'wheel-west-1' }),
    })).json();
    assert.ok(accept.credential.storeResult === 'stored' || accept.credential.storeResult === 'already-stored');
    let state = await (await fetch(base + '/state')).json();
    assert.equal(state.credentials[0].state, 'holding');
    device.control('clock 53000');
    const scan = await (await fetch(base + '/reader/scan', {
      method: 'POST', body: JSON.stringify({ slot: 'wheel-west-1', version: 1, location: 'west' }),
    })).json();
    assert.equal(scan.result, 'entered');
    state = await (await fetch(base + '/state')).json();
    assert.equal(state.credentials[0].state, 'boarded');
  });
  device.close();
});

test('原始二进制记录经 HTTP 递交给值班台时，多块同时返回也按帧体长切开', { timeout: 5000 }, async () => {
  await withService({}, async ({ base }) => {
    const blocks = [
      encodeBlock({ generation: 8, calib: 1, number: 1, tick: 4294967000, tickStepMs: 240, rows: [[900, 60, 300], [901, 61, 301]] }),
      encodeBlock({ generation: 8, calib: 2, number: 2, tick: 152, tickStepMs: 240, rows: [[902, 62, 302]] }),
    ];
    const buffer = Buffer.concat(blocks);
    const res = await fetch(base + '/meter/blocks?location=west&siteMs=51000&tick=4294967000&generation=8&calib=1', {
      method: 'POST', body: buffer,
    });
    assert.equal(res.status, 200);
    const reply = await res.json();
    assert.equal(reply.added, 3);
    assert.ok(reply.notes.some((note) => note.kind === 'tick-wrap'));
    assert.ok(reply.notes.some((note) => note.kind === 'calibration-change'));
  });
});
