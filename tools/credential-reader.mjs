import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export function credentialReader(config, port = 0) {
  let clock = 0;
  let online = true;
  let boot = 1;
  let sequence = 0;
  const local = new Map();
  const audit = [];
  const peers = new Set();

  function ticketEvent(ticket, action) {
    const item = { boot, seq:++sequence, clock, reader:config.reader, slot:ticket.slot, version:ticket.version, action };
    audit.push(item);
    return { result:action, event:item };
  }

  function handle(request) {
    if (!online && request.op !== 'scan') return { error:'没有外部联系' };
    if (request.op === 'audit') {
      if (!Number.isSafeInteger(request.after) || request.after < 0) return { error:'无效的查询游标' };
      return { boot, clock, events:audit.filter((event) => event.seq > request.after) };
    }
    if (request.op === 'state') return { boot, clock, slots:[...local.values()] };
    if (typeof request.slot !== 'string' || !request.slot || request.slot.length > 90 || !Number.isSafeInteger(request.version)) {
      return { error:'凭据格式无效' };
    }
    const key = JSON.stringify([request.slot, request.version]);
    if (request.op === 'store') {
      if (request.boot !== boot) return { error:'设备代次已改变', boot };
      const { notBefore, expires, location } = request;
      if (![notBefore, expires].every(Number.isSafeInteger) || notBefore >= expires || clock >= expires || !config.locations.includes(location)) {
        return { error:'凭据地点或时间无效' };
      }
      const previous = local.get(key);
      if (previous) {
        if (previous.notBefore !== notBefore || previous.expires !== expires || previous.location !== location) return { error:'同版凭据与已知内容矛盾' };
        return { result:'already-stored', boot };
      }
      if (local.size >= config.maxStored) return { error:'凭据的本地存位已用尽' };
      const item = { slot:request.slot, version:request.version, notBefore, expires, location, state:'stored' };
      local.set(key, item);
      return ticketEvent(item, 'stored');
    }
    const existing = local.get(key);
    if (!existing) return { result:'not-found', boot };
    if (request.op === 'cancel') {
      if (request.boot !== boot) return { error:'设备代次已改变', boot };
      if (existing.state !== 'stored') return { result:existing.state, boot };
      existing.state = 'cancelled';
      return ticketEvent(existing, 'cancelled');
    }
    if (request.op === 'scan') {
      if (clock < existing.notBefore || clock >= existing.expires || request.location !== existing.location) return { result:'outside-window', boot };
      if (existing.state !== 'stored') return { result:existing.state, boot };
      existing.state = 'entered';
      return ticketEvent(existing, 'entered');
    }
    return { error:'未识别的凭据操作' };
  }

  const server = createServer((socket) => {
    peers.add(socket);
    const reader = createInterface({ input:socket, crlfDelay:Infinity });
    socket.on('error', () => {});
    socket.on('close', () => { reader.close(); peers.delete(socket); });
    reader.on('line', (line) => {
      try {
        if (line.length > 4096) throw new Error('凭据帧过大');
        socket.write(`${JSON.stringify(handle(JSON.parse(line)))}\n`);
      } catch (error) { socket.write(`${JSON.stringify({ error:error.message })}\n`); }
    });
  });
  server.listen(port, '127.0.0.1');

  return { server, control(line) {
    const [op, value] = line.split(' ');
    if (op === 'clock' && /^\d{1,10}$/.test(value) && Number(value) >= clock) {
      clock = Number(value);
      for (const [key, ticket] of local) if (ticket.expires <= clock) local.delete(key);
    } else if (op === 'offline') online = false;
    else if (op === 'online') online = true;
    else if (op === 'restart') {
      boot += 1;
      if (!config.persistent) local.clear();
      for (const peer of peers) peer.destroy();
    } else throw new Error('未知的现场读头控制');
  }, close() {
    for (const peer of peers) peer.destroy();
    server.close();
  } };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const config = JSON.parse(await readFile(process.argv[2] ?? 'site/reader.json', 'utf8'));
  const device = credentialReader(config, Number(process.argv[3] ?? 0));
  device.server.on('listening', () => process.stdout.write(`${JSON.stringify({ port:device.server.address().port })}\n`));
  const control = createInterface({ input:process.stdin, crlfDelay:Infinity });
  control.on('line', (line) => {
    if (line === 'quit') control.close();
    else {
      try { device.control(line); }
      catch (error) { process.stdout.write(`${JSON.stringify({ error:error.message })}\n`); }
    }
  });
  control.on('close', device.close);
}
