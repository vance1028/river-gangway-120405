// 现场值班台服务。把接线台、测距盒、读头与踏板终端的设备事实收进来，
// 按 lib/engine.mjs 的口径办理“下一班靠泊 + 登船时段”，并以 HTTP 本机
// 端口对外提供办理结果与现场通知。
//
// 启动：
//   node tools/desk-service.mjs \
//     [--feed-port 9870] [--meter-url http://127.0.0.1:PORT] \
//     [--reader-port PORT] [--actuator-url http://127.0.0.1:PORT]
// 端口打印为一行 JSON：{"port":N}。
//
// 接口（全部 UTF-8 JSON，除 /meter/blocks 也接受 application/octet-stream）：
//   GET  /state                    台账快照
//   GET  /requests                 资料里的现场来件
//   POST /frame                    送一条信号包 {device,kind,data}
//   POST /frames                   送一组信号包
//   POST /plan    {requestId|request}  办理候选（含每段窗口与依据）
//   POST /accept  {requestId|request, berth, window, notBefore, expires, slot}
//                                  落盘办理结果；有读头时把许可写到该泊位
//   GET  /notices?atMs=            可送达的泊位与踏板准备通知
//   POST /dispatch {noticeIndex}   把踏板移位通知发给设备台架
//   POST /pulse   {startMs,endMs,boardingStartMs}
//   POST /mooring/extend {berth,boat,extendsToMs,incoming}
//   POST /meter/register {location,siteMs,tick,generation,calib}
//   POST /meter/blocks?location=..&siteMs=..&tick=..   原始二进制记录
//   POST /meter/read {location}    主动读测距盒 /register 与 /blocks
//   POST /reader/scan {slot,version,location}
//   GET  /reader/audit?after=0
//   POST /quit

import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DeskEngine } from '../lib/engine.mjs';
import { ReaderClient, CredentialDesk } from '../lib/credentials.mjs';

const MAX_BODY = 1 << 20;

async function readJson(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY) throw new Error('请求超出报文限制');
    chunks.push(chunk);
  }
  if (!length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function readBinary(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY) throw new Error('请求超出报文限制');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function createDeskService({
  contract,
  requests = [],
  actuator = null,
  readerHost = null,
  readerPort = null,
  meterUrl = null,
  port = 0,
} = {}) {
  let engine = new DeskEngine(contract, { deskRequests: requests, actuator });
  const reader = readerPort !== null && readerPort !== undefined
    ? new ReaderClient(readerHost ?? '127.0.0.1', readerPort)
    : null;
  const credentials = new CredentialDesk({});
  let boot = 1;
  let dispatchSequence = 0;

  function resolveRequest(input) {
    if (input?.request && typeof input.request === 'object') return input.request;
    const id = input?.requestId ?? input?.id;
    if (id !== undefined && id !== null) {
      const found = requests.find((item, index) => (item.id ?? index) === id || item.boat === id && item.grade === input.grade);
      if (found) return found;
    }
    const { request, ...rest } = input ?? {};
    return rest;
  }

  function summarizePlan(plan) {
    return {
      request: plan.request,
      atMs: plan.atMs,
      feasible: plan.feasible.map((option) => ({
        berth: option.berth,
        window: option.window,
        effectiveWindow: option.effectiveWindow,
        commandAtMs: option.move?.commandAtMs ?? null,
        readyAtMs: option.move?.serviceFromMs ?? null,
        assembled: option.assembled,
        gapWithinWindow: option.gapWithinWindow ?? null,
        notes: option.notes,
      })),
      alternatives: plan.options.filter((option) => !option.feasible).map((option) => ({
        berth: option.berth, reason: option.reason,
        rejected: option.rejected ?? null,
      })),
    };
  }

  const server = createServer(async (request, response) => {
    const reply = (code, body) => {
      response.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify(body));
    };
    const target = new URL(request.url, 'http://localhost');
    try {
      if (request.method === 'GET' && target.pathname === '/state') {
        return reply(200, engine.snapshot(credentials, { atMs: engine.nowMs }));
      }
      if (request.method === 'GET' && target.pathname === '/requests') {
        return reply(200, { requests });
      }
      if (request.method === 'POST' && target.pathname === '/frame') {
        const body = await readJson(request);
        engine.ingest(body);
        return reply(200, { nowMs: engine.nowMs });
      }
      if (request.method === 'POST' && target.pathname === '/frames') {
        const body = await readJson(request);
        for (const frame of body.frames ?? body) engine.ingest(frame);
        return reply(200, { nowMs: engine.nowMs });
      }
      if (request.method === 'POST' && target.pathname === '/plan') {
        const body = await readJson(request);
        const planRequest = resolveRequest(body);
        if (!planRequest?.boat || !planRequest?.berths) return reply(400, { error: '请求缺少船号或泊位' });
        const nowMs = Number.isFinite(body.nowMs) ? body.nowMs : engine.nowMs;
        const plan = engine.plan(planRequest, { nowMs });
        return reply(200, { plan: summarizePlan(plan), raw: plan });
      }
      if (request.method === 'POST' && target.pathname === '/accept') {
        const body = await readJson(request);
        const planRequest = resolveRequest(body);
        if (!planRequest) return reply(400, { error: '缺少请求' });
        const plan = engine.plan(planRequest, { nowMs: Number.isFinite(body.nowMs) ? body.nowMs : engine.nowMs });
        const berth = body.berth ?? plan.feasible[0]?.berth;
        const selected = body.berth
          ? plan.feasible.find((option) => option.berth === body.berth)
          : plan.feasible[0];
        if (!selected) return reply(409, { error: '没有可承诺窗口', plan: summarizePlan(plan) });
        const windowSpan = body.window ?? selected.effectiveWindow;
        const notBefore = body.notBefore ?? windowSpan.startMs;
        const expires = body.expires ?? windowSpan.endMs;
        const entry = engine.commit(planRequest, {
          berth, windowSpan, notBefore, expires, slot: body.slot ?? null,
        });
        let write = null;
        if (body.slot && reader) {
          write = await credentials.write({
            reader, slot: body.slot, location: berth, notBefore, expires,
          });
        }
        const notices = engine.notices({ credentialDesk: body.slot ? credentials : null });
        return reply(200, { commitment: entry, credential: write, notices });
      }
      if (request.method === 'GET' && target.pathname === '/notices') {
        const atMs = Number(target.searchParams.get('atMs') ?? engine.nowMs ?? NaN);
        return reply(200, engine.notices({ credentialDesk: credentials, atMs }));
      }
      if (request.method === 'POST' && target.pathname === '/dispatch') {
        const body = await readJson(request);
        if (!actuator) return reply(409, { error: '未配置踏板台架' });
        const atMs = Number.isFinite(body.atMs) ? body.atMs : engine.nowMs;
        const notices = engine.notices({ credentialDesk: credentials, atMs });
        const moves = notices.ready.filter((item) => item.kind === 'ramp-move');
        const notice = moves[body.noticeIndex ?? 0] ?? (body.noticeIndex === undefined ? notices.ready[0] : null);
        if (!notice || notice.kind !== 'ramp-move') return reply(409, { error: '该通知不需要踏板移位' });
        const current = await fetch(actuator + '/state').then((res) => res.json());
        const id = `desk-move-${++dispatchSequence}`;
        const result = await fetch(actuator + '/command', {
          method: 'POST',
          body: JSON.stringify({ id, key: notice.berth, expectedBoot: current.boot }),
        });
        const payload = await result.json();
        return reply(result.status === 409 ? 409 : 202, { id, key: notice.berth, response: payload });
      }
      if (request.method === 'POST' && target.pathname === '/pulse') {
        const body = await readJson(request);
        const pulse = engine.shortPulse(
          { startMs: body.startMs, endMs: body.endMs, label: '' },
          { maxDurationMs: body.maxDurationMs, boardingStartMs: body.boardingStartMs },
        );
        return reply(200, pulse);
      }
      if (request.method === 'POST' && target.pathname === '/mooring/extend') {
        const body = await readJson(request);
        return reply(200, engine.extendedMooring(body));
      }
      if (request.method === 'POST' && target.pathname === '/meter/register') {
        const body = await readJson(request);
        const location = body.location ?? 'west';
        engine.anchorMeter({
          siteMs: body.siteMs, tick: body.tick,
          generation: body.generation ?? null, calib: body.calib ?? null,
          location, uncertaintyMs: body.uncertaintyMs ?? engine.clock.meterUncertaintyMs,
        });
        return reply(200, { anchor: engine.meterAnchor });
      }
      if (request.method === 'POST' && target.pathname === '/meter/blocks') {
        const location = target.searchParams.get('location') ?? 'west';
        const siteMs = target.searchParams.get('siteMs');
        const tick = target.searchParams.get('tick');
        if (siteMs !== null && tick !== null) {
          engine.anchorMeter({
            siteMs: Number(siteMs), tick: Number(tick), location,
            generation: Number(target.searchParams.get('generation') ?? NaN) || null,
            calib: Number(target.searchParams.get('calib') ?? NaN) || null,
          });
        }
        const buffer = await readBinary(request);
        const added = engine.addMeterBlocks(location, buffer);
        return reply(200, {
          location, added: added.length,
          firstMs: added[0]?.siteMs ?? null, lastMs: added[added.length - 1]?.siteMs ?? null,
          notes: [...engine.meters.values()][0]?.notes.slice(-6) ?? [],
        });
      }
      if (request.method === 'POST' && target.pathname === '/meter/read') {
        if (!meterUrl) return reply(409, { error: '未配置测距盒' });
        const body = await readJson(request);
        const location = body.location ?? 'west';
        const register = await fetch(`${meterUrl}/register`).then((res) => res.json());
        engine.anchorMeter({
          siteMs: body.siteMs ?? engine.nowMs ?? 0,
          tick: register.tick,
          generation: register.generation, calib: register.calib,
          location,
        });
        const first = body.from ?? register.first ?? 1;
        const count = body.count ?? 4;
        const blocks = await fetch(`${meterUrl}/blocks?from=${first}&count=${count}`);
        if (blocks.status !== 200) {
          return reply(409, { error: '测距盒读数不可用', status: blocks.status, register });
        }
        const buffer = Buffer.from(await blocks.arrayBuffer());
        const added = engine.addMeterBlocks(location, buffer);
        return reply(200, { location, register, added: added.length });
      }
      if (request.method === 'POST' && target.pathname === '/reader/scan') {
        if (!reader) return reply(409, { error: '未配置读头' });
        const body = await readJson(request);
        const result = await credentials.scan({
          reader, slot: body.slot, location: body.location, version: body.version,
        });
        return reply(200, result);
      }
      if (request.method === 'POST' && target.pathname === '/reader/withdraw') {
        if (!reader) return reply(409, { error: '未配置读头' });
        const body = await readJson(request);
        const result = await credentials.withdraw({
          reader, slot: body.slot, location: body.location, version: body.version,
        });
        return reply(200, result);
      }
      if (request.method === 'GET' && target.pathname === '/reader/audit') {
        if (!reader) return reply(409, { error: '未配置读头' });
        const after = Number(target.searchParams.get('after') ?? 0);
        const result = await reader.audit(after);
        return reply(200, result);
      }
      if (request.method === 'POST' && target.pathname === '/quit') {
        reply(200, { closing: true });
        setTimeout(() => server.close(), 10);
        return undefined;
      }
      return reply(404, { error: '无此值班台接口' });
    } catch (error) {
      return reply(400, { error: error.message });
    }
  });

  await new Promise((resolveListen) => {
    server.listen(port, '127.0.0.1', resolveListen);
  });
  if (reader) {
    // 读头代次随查询刷新，避免重启后用旧 boot 写入。
    reader.state().then((state) => {
      boot = state.boot;
      if (state.boot) credentials.boot = { east: state.boot, west: state.boot };
    }).catch(() => {});
  }

  return {
    server,
    engine,
    credentials,
    reader,
    async close() {
      reader?.close();
      await new Promise((resolveClose) => {
        server.close(resolveClose);
        // fetch 的 keep-alive 连接不主动断开会让 close 一直等；这里显式清理。
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    },
  };
}

// 把接线台当作 TCP 客户端接入：每条 NDJSON 就是一条信号包。
export function connectFeed({ port, host = '127.0.0.1', onFrame, onError = () => {} }) {
  const socket = createConnection({ host, port });
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  lines.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    try {
      onFrame(JSON.parse(text));
    } catch (error) {
      onError(error);
    }
  });
  socket.on('error', onError);
  return socket;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const args = process.argv.slice(2);
  const readFlag = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : null;
  };
  const contract = JSON.parse(await readFile(readFlag('--contract') ?? 'site/contract.json', 'utf8'));
  const requests = JSON.parse(await readFile(readFlag('--requests') ?? 'site/desk-requests.json', 'utf8'));
  const actuatorConfig = JSON.parse(await readFile(readFlag('--actuator') ?? 'site/actuator.json', 'utf8'));
  const readerConfig = JSON.parse(await readFile(readFlag('--reader-config') ?? 'site/reader.json', 'utf8'));
  const service = await createDeskService({
    contract,
    requests,
    actuator: actuatorConfig,
    readerHost: readFlag('--reader-host') ?? '127.0.0.1',
    readerPort: readFlag('--reader-port') ? Number(readFlag('--reader-port')) : null,
    meterUrl: readFlag('--meter-url'),
    port: Number(readFlag('--port') ?? 0),
  });
  void readerConfig;
  service.server.on('listening', () => {
    process.stdout.write(`${JSON.stringify({ port: service.server.address().port })}\n`);
  });
  const feedPort = readFlag('--feed-port');
  if (feedPort) {
    connectFeed({
      port: Number(feedPort),
      onFrame: (frame) => {
        try { service.engine.ingest(frame); } catch (error) {
          process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
        }
      },
      onError: (error) => process.stdout.write(`${JSON.stringify({ feedError: error.message })}\n`),
    });
  }
  const readerPort = readFlag('--reader-port');
  void readerPort;
  const consoleInput = createInterface({ input: process.stdin, crlfDelay: Infinity });
  consoleInput.on('line', (line) => {
    if (line === 'quit') consoleInput.close();
    else if (line.trim()) {
      try { service.engine.ingest(JSON.parse(line)); } catch (error) {
        process.stdout.write(`${JSON.stringify({ error: error.message })}\n`);
      }
    }
  });
  consoleInput.on('close', () => service.close());
}
