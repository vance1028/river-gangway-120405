// 测试共用的合成场景构造。只用 site/ 下的资料；额外报文按资料格式生成。
// 不依赖任何网络端口之外的现场设施。

import { readFile } from 'node:fs/promises';
import { DeskEngine } from '../lib/engine.mjs';

const root = import.meta.url;

export async function loadJson(name) {
  return JSON.parse(await readFile(new URL(`../site/${name}`, root), 'utf8'));
}

export async function loadCapture() {
  return (await readFile(new URL('../site/capture.ndjson', root), 'utf8'))
    .trimEnd().split('\n').map((line) => JSON.parse(line));
}

export async function loadMeterInput() {
  return (await readFile(new URL('../site/meter-input.ndjson', root), 'utf8'))
    .trimEnd().split('\n').map((line) => JSON.parse(line));
}

export async function baseEngine({ withRequests = true } = {}) {
  const contract = await loadJson('contract.json');
  const requests = withRequests ? await loadJson('desk-requests.json') : [];
  const engine = new DeskEngine(contract, { deskRequests: requests });
  for (const frame of await loadCapture()) engine.ingest(frame);
  return { engine, contract, requests };
}

// 把 site/meter-input.ndjson 的操作序回放成测距盒采样记录。
// 块头按设备格式生成：代次、校准、记录号、块首 tick、240 ms 间隔。
export async function meterBlocks({ startSiteMs = 51000, startTick = 4294967100, generation = 8, calib = 1 } = {}) {
  const { encodeBlock } = await import('../lib/meter.mjs');
  const ops = await loadMeterInput();
  const blocks = [];
  let tick = startTick;
  let number = 0;
  let currentCalib = calib;
  for (const op of ops) {
    if (op.op === 'sample') {
      const block = encodeBlock({
        generation, calib: currentCalib, number: ++number, tick, tickStepMs: 240, rows: op.values,
      });
      blocks.push({ block, calib: currentCalib, tick });
      tick = (tick + 240 * op.values.length) % 2 ** 32;
    } else if (op.op === 'skip') {
      tick = (tick + op.steps * 240) % 2 ** 32;
    } else if (op.op === 'zero') {
      currentCalib = op.calib;
    }
  }
  return { blocks, startSiteMs, startTick, generation };
}

export function frame(device, kind, data) {
  return { device, kind, data };
}
