import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { credentialReader } from '../tools/credential-reader.mjs';

test('现场终端在掉线时按本地凭据限期核验，重连后可查见证', { timeout: 3000 }, async (context) => {
  const config = JSON.parse(await readFile('site/reader.json', 'utf8'));
  const device = credentialReader(config);
  await once(device.server, 'listening');
  context.after(device.close);
  const socket = createConnection(device.server.address().port, '127.0.0.1');
  await once(socket, 'connect');
  const lines = createInterface({ input:socket });
  const data = { slot:'onsite-5', version:2, location:config.locations[0] };
  async function send(op, value) {
    const next = once(lines, 'line');
    socket.write(`${JSON.stringify({ op,...data,...value })}\n`);
    return JSON.parse((await next)[0]);
  }
  assert.equal((await send('store',{ boot:1, notBefore:100, expires:1000 })).result,'stored');
  assert.equal((await send('scan')).result,'outside-window');
  device.control('clock 100');
  device.control('offline');
  assert.equal((await send('scan')).result,'entered');
  assert.equal((await send('cancel',{ boot:1 })).error,'没有外部联系');
  device.control('online');
  assert.deepEqual((await send('audit',{ after:1 })).events.map((event) => event.action), ['entered']);
});
