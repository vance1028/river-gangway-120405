// 凭据与读头。许可要写到对应泊位的现场读头（credentialReader）。读头只
// 识别实际到过它的凭据，离线也执行扫描并保留证据；凭据是否“已上船”以
// 读头的 entered 事件为准，不能以服务发出的 store 为准。
//
// 靠泊后延长登船时，离线读头可能仍握有先前许可。值班台必须能分清：
//   - boarded：已上船（读头登记 entered）
//   - holding：持证但仍在候船（凭据已写入但尚未 scan/entered）
//   - excluded：确定不能再走这一泊位（凭据被撤下或落在窗口外）
//
// 凭据编号槽位有限；服务为同一批次的每一段窗口分配不同版本，避免“旧许可
// 仍可上船”的歧义。

import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

export function credentialLocation(location) {
  return location;
}

export class ReaderClient {
  constructor(host, port) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.lines = null;
    this.pending = [];
    this.lastError = null;
    this.connecting = null;
  }

  async connect() {
    if (this.socket && !this.socket.destroyed) return this;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const socket = createConnection({ host: this.host, port: this.port });
      this.socket = socket;
      await once(socket, 'connect');
      this.lines = createInterface({ input: socket, crlfDelay: Infinity });
      this.lines.on('line', (line) => {
        const waiter = this.pending.shift();
        if (waiter) waiter.resolve(JSON.parse(line));
      });
      socket.on('error', (error) => { this.lastError = error; });
      socket.on('close', () => {
        for (const waiter of this.pending) waiter.reject(new Error('读头连接关闭'));
        this.pending = [];
        if (this.socket === socket) this.socket = null;
      });
      this.connecting = null;
      return this;
    })().catch((error) => {
      this.connecting = null;
      this.socket = null;
      throw error;
    });
    return this.connecting;
  }

  async send(request) {
    await this.connect();
    const reply = new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
    this.socket.write(`${JSON.stringify(request)}\n`);
    return reply;
  }

  async state() {
    return this.send({ op: 'state' });
  }

  async store({ slot, version, boot, notBefore, expires, location }) {
    return this.send({ op: 'store', slot, version, boot, notBefore, expires, location });
  }

  async scan({ slot, version, location }) {
    return this.send({ op: 'scan', slot, version, location });
  }

  async cancel({ slot, version, boot }) {
    return this.send({ op: 'cancel', slot, version, boot });
  }

  async audit(after = 0) {
    return this.send({ op: 'audit', after });
  }

  close() {
    if (this.socket) this.socket.destroy();
    this.socket = null;
  }
}

// 在一组读头连接上执行所需动作，记录每段窗口实际核验的线路。
export class CredentialDesk {
  constructor({ bootByLocation } = {}) {
    this.boot = bootByLocation ?? {};
    this.issued = new Map(); // slot -> version
    this.nextVersion = 1;
    this.ledger = [];
    this.sequence = 0;
  }

  bootFor(location) {
    return this.boot[location] ?? 1;
  }

  // 写入许可。许可必须覆盖 [notBefore, expires)，地点为泊位。
  async write({ reader, slot, location, notBefore, expires }) {
    const version = this.issueVersion(slot);
    const response = await reader.store({
      slot, version, boot: this.bootFor(location), notBefore, expires, location,
    });
    const entry = {
      id: ++this.sequence,
      slot,
      version,
      location,
      notBefore,
      expires,
      storeResult: response.result ?? null,
      storeError: response.error ?? null,
      boot: this.bootFor(location),
      state: response.result === 'stored' || response.result === 'already-stored' ? 'holding' : 'rejected',
    };
    this.ledger.push(entry);
    return entry;
  }

  issueVersion(slot) {
    if (!this.issued.has(slot)) this.issued.set(slot, 0);
    const version = this.issued.get(slot) + 1;
    this.issued.set(slot, version);
    return version;
  }

  // 现场 scan 后的证据；离线也执行。返回读头登记的动作。
  async scan({ reader, slot, location, version }) {
    const effective = version ?? this.issued.get(slot) ?? 1;
    const response = await reader.scan({ slot, version: effective, location });
    const entryId = this.find(slot, effective, location);
    if (entryId) {
      if (response.result === 'entered') entryId.state = 'boarded';
      else if (response.result === 'outside-window' || response.result === 'cancelled') entryId.state = 'excluded';
    }
    return { slot, location, version: effective, ...response };
  }

  find(slot, version, location) {
    return this.ledger.find((entry) => entry.slot === slot && entry.version === version && entry.location === location) ?? null;
  }

  async withdraw({ reader, slot, location, version }) {
    const effective = version ?? this.issued.get(slot) ?? 1;
    const response = await reader.cancel({ slot, version: effective, boot: this.bootFor(location) });
    const entry = this.find(slot, effective, location);
    if (entry && response.result === 'cancelled') entry.state = 'excluded';
    return { slot, location, version: effective, ...response };
  }

  // 靠泊后延长登船：已经持证但在候船的人仍在 holding，已上船的是 boarded，
  // 撤销或超窗的人明确 excluded。
  disposition() {
    return {
      boarded: this.ledger.filter((entry) => entry.state === 'boarded'),
      holding: this.ledger.filter((entry) => entry.state === 'holding'),
      excluded: this.ledger.filter((entry) => entry.state === 'excluded' || entry.state === 'rejected'),
    };
  }

  // 每一段窗口实际核验的线路。
  linesRendered() {
    return this.ledger.map((entry) => ({
      slot: entry.slot,
      version: entry.version,
      location: entry.location,
      notBefore: entry.notBefore,
      expires: entry.expires,
      state: entry.state,
      storeResult: entry.storeResult,
    }));
  }
}
