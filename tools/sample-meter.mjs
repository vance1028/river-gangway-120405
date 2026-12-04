import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const UINT32 = 2 ** 32;

export function meterEndpoint(spec, port = 0) {
  const pending = new Map();
  let generation = spec.startGeneration;
  let calib = spec.startCalibration;
  let tick = spec.startTick;
  let number = 0;
  let online = true;
  let location = spec.initialLocation;

  const server = createServer((request, response) => {
    const target = new URL(request.url, 'http://localhost');
    const send = (code, json) => response.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    if (request.method !== 'GET') return send(405, { message: '该设备仅提供读数' });
    if (!online) return send(503, { message: '通道断开' });
    if (target.pathname === '/register') {
      return send(200, { device:spec.device, generation, calib, tick, location, first:pending.keys().next().value ?? 0, last:number });
    }
    if (target.pathname === '/blocks') {
      const received = Number(target.searchParams.get('from') ?? 1);
      const maximum = Number(target.searchParams.get('count') ?? 4);
      if (!Number.isSafeInteger(received) || received < 1 || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 16) {
        return send(400, { message: '读取位置超出协议' });
      }
      const start = pending.keys().next().value ?? 0;
      if (start !== 0 && received < start) return send(410, { generation, first:start, last:number });
      const blocks = [...pending.entries()].filter(([key]) => key >= received).slice(0, maximum).map(([, value]) => value);
      const payload = Buffer.concat(blocks);
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'x-generation': generation, 'x-block-count': blocks.length });
      response.end(payload);
      return;
    }
    return send(404, { message: '设备没有这个寄存器' });
  });
  server.listen(port, '127.0.0.1');

  function add(values) {
    if (!Array.isArray(values) || !values.length || values.length > 64
        || values.some((row) => !Array.isArray(row) || row.length !== spec.channels
          || row.some((v) => !Number.isInteger(v) || v < -32768 || v > 32767))) throw new Error('模拟量超出读数上限');
    const header = 18;
    const block = Buffer.alloc(header + 2 * values.length * spec.channels);
    block.writeUInt16BE(block.length - 2, 0);
    block.writeUInt16BE(generation, 2);
    block.writeUInt16BE(calib, 4);
    block.writeUInt32BE(++number, 6);
    block.writeUInt32BE(tick, 10);
    block.writeUInt16BE(spec.tickStepMs, 14);
    block.writeUInt8(spec.channels, 16);
    block.writeUInt8(values.length, 17);
    let offset = header;
    for (const row of values) {
      for (const value of row) {
        block.writeInt16BE(value, offset);
        offset += 2;
      }
    }
    tick = (tick + spec.tickStepMs * values.length) % UINT32;
    pending.set(number, block);
    if (pending.size > spec.buffers) pending.delete(pending.keys().next().value);
  }

  return { server, control(line) {
    const value = JSON.parse(line);
    if (value.op === 'sample') add(value.values);
    else if (value.op === 'offline') online = false;
    else if (value.op === 'online') online = true;
    else if (value.op === 'zero' && Number.isInteger(value.calib) && value.calib >= 0 && value.calib <= 65535) calib = value.calib;
    else if (value.op === 'mount' && typeof value.location === 'string' && value.location.length < 80) location = value.location;
    else if (value.op === 'skip' && Number.isSafeInteger(value.steps) && value.steps > 0 && value.steps <= 10000) {
      tick = (tick + value.steps * spec.tickStepMs) % UINT32;
    } else if (value.op === 'restart') {
      generation = (generation + 1) & 0xffff;
      tick = 0;
      number = 0;
      pending.clear();
    } else throw new Error('无法识别的仪表台架指令');
  } };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const spec = JSON.parse(await readFile(process.argv[2] ?? 'site/meter.json', 'utf8'));
  const meter = meterEndpoint(spec, Number(process.argv[3] ?? 0));
  meter.server.on('listening', () => process.stdout.write(`${JSON.stringify({ port:meter.server.address().port })}\n`));
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    try {
      if (line === 'quit') input.close();
      else meter.control(line);
    } catch (error) { process.stdout.write(`${JSON.stringify({ error:error.message })}\n`); }
  });
  input.on('close', () => meter.server.close());
}
