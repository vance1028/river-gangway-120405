import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';

async function inputJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 4096) throw new Error('设备操作超出报文限制');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

export function controlBench(config, port = 0) {
  let now = 0;
  let boot = 1;
  let state = config.initial;
  let connected = true;
  let sequence = 0;
  let running = null;
  const operations = new Map();
  const logs = [];

  function record(id, status, key, time) {
    const event = { seq: ++sequence, device: config.device, boot, id, status, key, time };
    logs.push(event);
    return event;
  }

  function snapshot() {
    return { device: config.device, now, boot, state, running };
  }

  const server = createServer(async (request, response) => {
    const reply = (code, body) => {
      response.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body));
    };
    if (!connected) return reply(503, { state: 'unreachable' });
    const target = new URL(request.url, 'http://localhost');
    if (request.method === 'GET' && target.pathname === '/state') return reply(200, snapshot());
    if (request.method === 'GET' && target.pathname === '/events') {
      const after = Number(target.searchParams.get('after') ?? 0);
      if (!Number.isSafeInteger(after) || after < 0 || after > sequence) return reply(400, { error: '事件位置无效' });
      return reply(200, { boot, events: logs.filter((item) => item.seq > after) });
    }
    if (request.method !== 'POST' || target.pathname !== '/command') return reply(404, { error: '无此设备操作' });

    try {
      const { id, key, expectedBoot } = await inputJson(request);
      if (!connected) return reply(503, { state: 'unreachable' });
      if (expectedBoot !== boot) return reply(409, { boot, error: '启动周期改变' });
      if (typeof id !== 'string' || !id || id.length > 80 || !Object.hasOwn(config.commands, key)) {
        return reply(400, { boot, error: '操作标识或挡位无效' });
      }
      const previous = operations.get(id);
      if (previous) {
        if (previous.key !== key) return reply(409, { boot, error: '同一操作编号的参数冲突' });
        return reply(200, previous);
      }
      if (running) return reply(409, { boot, running, error: '设备正在自行完成上一步' });
      const command = config.commands[key];
      const accepted = record(id, 'accepted', key, now);
      operations.set(id, accepted);
      if (command.durationMs > 0) {
        running = { id, key, until: now + command.durationMs };
      } else {
        state = command.state;
        operations.set(id, record(id, 'applied', key, now));
      }
      return reply(202, accepted);
    } catch (error) {
      return reply(400, { boot, error: error.message });
    }
  });
  server.listen(port, '127.0.0.1');

  return {
    server,
    control(line) {
      const [operation, time] = line.split(' ');
      if (operation === 'offline') connected = false;
      else if (operation === 'online') connected = true;
      else if (operation === 'restart') {
        if (running) record(running.id, 'interrupted', running.key, now);
        operations.clear();
        boot += 1;
        running = null;
        state = config.afterRestart;
      } else if (operation === 'clock' && /^\d{1,10}$/.test(time) && Number(time) >= now) {
        now = Number(time);
        while (running && running.until <= now) {
          const command = config.commands[running.key];
          const restoring = running.phase === 'restore';
          state = restoring ? command.restoreState : command.state;
          operations.set(running.id, record(running.id, restoring ? 'restored' : 'applied', running.key, running.until));
          if (command.restoreAfterMs && !restoring) {
            running = { ...running, phase: 'restore', until: running.until + command.restoreAfterMs };
          } else running = null;
        }
      } else throw new Error('无法识别的设备台架指令');
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const config = JSON.parse(await readFile(process.argv[2] ?? 'site/actuator.json', 'utf8'));
  const bench = controlBench(config, Number(process.argv[3] ?? 0));
  bench.server.on('listening', () => process.stdout.write(`${JSON.stringify({ port: bench.server.address().port })}\n`));
  const controls = createInterface({ input: process.stdin, crlfDelay: Infinity });
  controls.on('line', (line) => {
    if (line === 'quit') controls.close();
    else {
      try { bench.control(line); }
      catch (error) { process.stdout.write(`${JSON.stringify({ error: error.message })}\n`); }
    }
  });
  controls.on('close', () => bench.server.close());
}
