import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { controlBench } from '../tools/control-bench.mjs';

test('现场设备以实际完成时刻回报动作并隔离重新上电', { timeout: 3000 }, async (context) => {
  const config = JSON.parse(await readFile('site/actuator.json', 'utf8'));
  const bench = controlBench(config);
  await once(bench.server, 'listening');
  context.after(() => bench.server.close());
  const path = `http://127.0.0.1:${bench.server.address().port}`;
  const [key, command] = Object.entries(config.commands).find(([, item]) => item.durationMs > 0);
  const write = (id, expectedBoot) => fetch(path + '/command', {
    method: 'POST', body: JSON.stringify({ id, key, expectedBoot }),
  });
  assert.equal((await write('operation-a', 1)).status, 202);
  assert.equal((await (await fetch(path + '/state')).json()).state, config.initial);
  assert.equal((await write('operation-b', 1)).status, 409);
  bench.control('offline');
  assert.equal((await fetch(path + '/state')).status, 503);
  bench.control(`clock ${command.durationMs}`);
  bench.control('online');
  assert.equal((await (await fetch(path + '/state')).json()).state, command.state);
  const current = await (await fetch(path + '/events?after=1')).json();
  assert.deepEqual(current.events.map(({ status, time }) => [status, time]), [['applied', command.durationMs]]);
  bench.control('restart');
  assert.equal((await write('operation-c', 1)).status, 409);
  assert.equal((await (await fetch(path + '/state')).json()).state, config.afterRestart);
});
