// 西泊位测距盒。原始二进制记录解析 + 采样流对回波身份的解释。
//
// 头字段（大端）：
//   +0  u16 帧体长（不含自身，故整条记录 = 长度 + 2）
//   +2  u16 启动代次 generation
//   +4  u16 校准编号 calib
//   +6  u32 该代次记录号 number
//   +10 u32 块首本地时刻 tick（32 位无符号，会回绕）
//   +14 u16 间隔毫秒 tickStepMs
//   +16 u8  采样通道数 channels
//   +17 u8  采样点数 points
//   +18 起每点按通道排列的 i16 原码。
//
// 通道语义（与现场量尺对照）：
//   0 水面回波毫米
//   1 岸到船沿毫米（离岸间隙 gap 的直接测量）
//   2 踏板端点毫米（踏板端相对岸面的高差 rise 的直接测量）
// 负值代表该角度没有收到回波，不参与判定。
//
// 校准 2 相对校准 1 让三道读数分别加 12、减 4、减 7；要还原到同一标尺，
// 应对原码做反向修正：水面 -12、间隙 +4、高差 +7。修正后的值再与人工
// 量尺比对，若一致就是“校准变化”，否则才可能是物理变化。
//
// 时钟：tick 按 32 位无符号回绕，采样块读回时刻也不是现场事件时钟。服务
// 用一个锚点（现场时刻, 本地 tick）换算；跨回绕只能用模差，不能当两台表。

import { span } from './intervals.mjs';

const UINT32 = 2 ** 32;
const INT32 = 2 ** 31;

export const CALIBRATION_CORRECTION = Object.freeze({
  1: [0, 0, 0],
  2: [-12, 4, 7],
});

export const CHANNEL = Object.freeze({ water: 0, gap: 1, rise: 2 });

export function signedTickDelta(fromTick, toTick) {
  return ((toTick - fromTick + INT32 + UINT32) % UINT32) - INT32;
}

export function sampleTickMs(blockTick, index, tickStepMs) {
  return ((blockTick >>> 0) + index * (tickStepMs >>> 0)) % UINT32;
}

export function correctRow(row, calib, table = CALIBRATION_CORRECTION) {
  const offsets = table[calib] ?? null;
  return row.map((value, channel) => (
    value < 0 ? value : value + (offsets?.[channel] ?? 0)
  ));
}

export function decodeBlocks(buffer) {
  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer);
  const records = [];
  const errors = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (buffer.length - offset < 18) {
      errors.push({ reason: 'truncated-header', offset, remaining: buffer.length - offset });
      break;
    }
    const length = buffer.readUInt16BE(offset);
    const total = length + 2;
    if (offset + total > buffer.length) {
      errors.push({ reason: 'truncated-body', offset, length, remaining: buffer.length - offset });
      break;
    }
    const header = {
      length,
      generation: buffer.readUInt16BE(offset + 2),
      calib: buffer.readUInt16BE(offset + 4),
      number: buffer.readUInt32BE(offset + 6),
      tick: buffer.readUInt32BE(offset + 10),
      tickStepMs: buffer.readUInt16BE(offset + 14),
      channels: buffer.readUInt8(offset + 16),
      points: buffer.readUInt8(offset + 17),
    };
    const body = buffer.subarray(offset + 18, offset + total);
    const expected = header.points * header.channels * 2;
    if (body.length !== expected) {
      errors.push({ reason: 'point-count-mismatch', offset, expected, actual: body.length });
      offset += total;
      continue;
    }
    const rows = [];
    for (let point = 0; point < header.points; point += 1) {
      const row = [];
      for (let channel = 0; channel < header.channels; channel += 1) {
        row.push(body.readInt16BE((point * header.channels + channel) * 2));
      }
      rows.push(row);
    }
    records.push({
      header,
      rows,
      sampleTicks: rows.map((_, index) => sampleTickMs(header.tick, index, header.tickStepMs)),
      byteOffset: offset,
    });
    offset += total;
  }
  return { records, errors };
}

// tick 与现场时基的换算锚点。anchor = { siteMs, tick, uncertaintyMs }。
export function tickToSite(anchor, tick) {
  if (!anchor) return null;
  return anchor.siteMs + signedTickDelta(anchor.tick, tick);
}

export function siteToTick(anchor, siteMs) {
  if (!anchor) return null;
  return ((anchor.tick >>> 0) + (siteMs - anchor.siteMs)) % UINT32;
}

// 逐点解释。calibrationCorrected 给出与量尺同一标尺的三道读数。
export function interpretPoint(row, { calib, tick, tickStepMs, anchor, table = CALIBRATION_CORRECTION }) {
  const corrected = correctRow(row, calib, table);
  return {
    tick,
    tickStepMs,
    siteMs: anchor ? tickToSite(anchor, tick) : null,
    uncertaintyMs: anchor?.uncertaintyMs ?? 0,
    calib,
    waterMm: corrected[CHANNEL.water] >= 0 ? corrected[CHANNEL.water] : null,
    gapMm: corrected[CHANNEL.gap] >= 0 ? corrected[CHANNEL.gap] : null,
    riseMm: corrected[CHANNEL.rise] >= 0 ? corrected[CHANNEL.rise] : null,
    raw: row,
  };
}

export class MeterSession {
  constructor({ anchor = null, spec = null, surgeThresholdMm = 18, surgeWithinMs = 720 } = {}) {
    this.anchor = anchor;
    this.spec = spec;
    this.surgeThresholdMm = surgeThresholdMm;
    this.surgeWithinMs = surgeWithinMs;
    this.samples = [];
    this.notes = [];
    this.generation = null;
    this.calibration = null;
    this.lastTick = null;
    this.lastNumber = null;
    this.previousWater = null;
    this.sequence = 0;
  }

  // 读一块或多块记录。从 register 的锚点或调用方给的锚点换算现场时刻。
  addBlocks(buffer) {
    const { records, errors } = decodeBlocks(buffer);
    for (const error of errors) this.notes.push({ kind: 'decode-error', ...error });
    const added = [];
    for (const record of records) {
      const header = record.header;
      if (this.generation !== null && header.generation !== this.generation) {
        this.notes.push({
          kind: 'generation-change',
          from: this.generation,
          to: header.generation,
          tick: header.tick,
          text: '仪表重新上电，启用新的代次、时钟与记录号；不能与旧代次当成同一段连续流',
        });
      }
      if (this.calibration !== null && header.calib !== this.calibration) {
        this.notes.push({
          kind: 'calibration-change',
          from: this.calibration,
          to: header.calib,
          atMs: tickToSite(this.anchor, header.tick),
          text: `校准编号由 ${this.calibration} 变为 ${header.calib}；读数按新校准解释`,
        });
      }
      if (this.lastNumber !== null && header.number <= this.lastNumber && header.generation === this.generation) {
        this.notes.push({ kind: 'record-order', previous: this.lastNumber, current: header.number });
      }
      const blockStart = tickToSite(this.anchor, header.tick);
      const expectedTick = this.lastTick === null
        ? header.tick
        : ((this.lastTick >>> 0) + header.tickStepMs);
      if (record.sampleTicks.length > 1) {
        // 回绕本身只是模运算，不当成新设备；跨过 2^32 边界要留一条说明。
        for (let i = 1; i < record.sampleTicks.length; i += 1) {
          if (record.sampleTicks[i - 1] > record.sampleTicks[i]) {
            this.notes.push({
              kind: 'tick-wrap',
              atMs: tickToSite(this.anchor, record.sampleTicks[i]),
              from: record.sampleTicks[i - 1],
              to: record.sampleTicks[i],
              text: '本地时钟跨过 32 位回绕，仍是同一台仪表',
            });
          }
        }
      }
      if (this.lastTick !== null && header.tick < this.lastTick
          && signedTickDelta(this.lastTick, header.tick) > 0
          && signedTickDelta(this.lastTick, header.tick) < 10000) {
        this.notes.push({
          kind: 'tick-wrap',
          atMs: blockStart,
          from: this.lastTick,
          to: header.tick,
          text: '本地时钟跨过 32 位回绕，仍是同一台仪表',
        });
      }
      if (this.lastTick !== null) {
        const gapMs = signedTickDelta(this.lastTick, header.tick) - this.lastTickStepMs;
        if (gapMs > 0) {
          this.notes.push({
            kind: 'observation-gap',
            fromMs: tickToSite(this.anchor, this.lastTick),
            toMs: blockStart,
            gapMs,
            missingSamples: Math.round(gapMs / (header.tickStepMs || 1)),
            text: `测点空档约 ${gapMs} ms；空档内不能确认回波、坡度或连续间隙`,
          });
        }
      }
      if (this.lastTick !== null && this.lastTickStepMs !== header.tickStepMs) {
        this.notes.push({ kind: 'interval-change', from: this.lastTickStepMs, to: header.tickStepMs });
      }
      this.generation = header.generation;
      this.calibration = header.calib;
      this.lastNumber = header.number;
      this.lastTickStepMs = header.tickStepMs;
      record.rows.forEach((row, index) => {
        const tick = record.sampleTicks[index];
        const point = interpretPoint(row, {
          calib: header.calib,
          tick,
          tickStepMs: header.tickStepMs,
          anchor: this.anchor,
        });
        const sample = {
          id: ++this.sequence,
          ...point,
          generation: header.generation,
          number: header.number,
          index,
          record: true,
        };
        this.samples.push(sample);
        this.detectSurge(sample);
        added.push(sample);
      });
      this.lastTick = record.sampleTicks[record.sampleTicks.length - 1];
    }
    this.sort();
    return added;
  }

  sort() {
    this.samples.sort((a, b) => {
      if (a.siteMs !== null && b.siteMs !== null) return a.siteMs - b.siteMs || a.id - b.id;
      return a.id - b.id;
    });
  }

  detectSurge(sample) {
    if (sample.waterMm === null) return;
    if (this.previousWater === null) { this.previousWater = sample; return; }
    const delta = sample.waterMm - this.previousWater.waterMm;
    const across = sample.siteMs !== null && this.previousWater.siteMs !== null
      ? sample.siteMs - this.previousWater.siteMs : Infinity;
    if (Math.abs(delta) >= this.surgeThresholdMm && across <= this.surgeWithinMs) {
      const note = {
        kind: 'meter-surge',
        atMs: sample.siteMs,
        deltaMm: delta,
        fromMm: this.previousWater.waterMm,
        toMm: sample.waterMm,
        text: `相邻采样水面跳动 ${delta} mm，属短时浪涌；不据此改写船位或已确立窗口`,
      };
      this.notes.push(note);
      sample.surge = true;
    }
    this.previousWater = sample;
  }

  // 覆盖时段：每个点到下一个点有效；有空档或代次变化时留出未覆盖部分。
  coverageSpans({ fromMs = -Infinity, toMs = Infinity } = {}) {
    const spans = [];
    for (let i = 0; i < this.samples.length; i += 1) {
      const sample = this.samples[i];
      if (sample.siteMs === null) continue;
      const next = this.samples[i + 1];
      const end = next && next.siteMs !== null ? Math.min(next.siteMs, toMs) : Math.min(sample.siteMs + 480, toMs);
      const u = sample.uncertaintyMs ?? 0;
      const start = Math.max(sample.siteMs + u, fromMs);
      const stop = Math.max(start, end - u);
      if (start < stop) spans.push({ startMs: start, endMs: stop, sampleId: sample.id });
    }
    return spans;
  }

  // 离岸间隙在时段内是否连续可证。相邻采样之间不超过 maxGapMs，且间隙通道
  // 都有回波，才算覆盖；空档本身（skip / offline / 代次变化）会切断覆盖。
  gapCoverageSpans({ fromMs = -Infinity, toMs = Infinity, maxGapMs = null } = {}) {
    const tolerance = maxGapMs ?? Math.max(360, Math.round(1.5 * (this.lastTickStepMs ?? 240)));
    const rows = this.samples.filter((sample) => sample.siteMs !== null
      && sample.gapMm !== null
      && sample.siteMs >= fromMs && sample.siteMs <= toMs);
    if (!rows.length) return [];
    const u = rows[0].uncertaintyMs ?? 0;
    const spans = [];
    let startMs = rows[0].siteMs - u;
    let previousMs = rows[0].siteMs;
    let previousId = rows[0].id;
    for (const row of rows.slice(1)) {
      if (row.siteMs - previousMs > tolerance) {
        spans.push(span(startMs, previousMs + u));
        startMs = row.siteMs - u;
      }
      previousMs = row.siteMs;
      previousId = row.id;
    }
    spans.push(span(startMs, previousMs + tolerance));
    return spans.filter((piece) => piece.startMs < piece.endMs);
  }

  // 水面通道的直接覆盖（用于无间隙来源时判断坡度仍可估）。
  waterCoverageSpans({ fromMs = -Infinity, toMs = Infinity, maxGapMs = null } = {}) {
    const tolerance = maxGapMs ?? Math.max(360, Math.round(1.5 * (this.lastTickStepMs ?? 240)));
    const rows = this.samples.filter((sample) => sample.siteMs !== null
      && sample.waterMm !== null
      && sample.siteMs >= fromMs && sample.siteMs <= toMs);
    if (!rows.length) return [];
    const u = rows[0].uncertaintyMs ?? 0;
    const spans = [];
    let startMs = rows[0].siteMs - u;
    let previousMs = rows[0].siteMs;
    for (const row of rows.slice(1)) {
      if (row.siteMs - previousMs > tolerance) {
        spans.push(span(startMs, previousMs + u));
        startMs = row.siteMs - u;
      }
      previousMs = row.siteMs;
    }
    spans.push(span(startMs, previousMs + tolerance));
    return spans.filter((piece) => piece.startMs < piece.endMs);
  }

}

// 构造一条二进制记录（供台架与测试生成与设备端一致的报文）。
export function encodeBlock({ generation, calib, number, tick, tickStepMs, rows }) {
  const channels = rows[0]?.length ?? 0;
  const header = 18;
  const block = Buffer.alloc(header + 2 * rows.length * channels);
  block.writeUInt16BE(block.length - 2, 0);
  block.writeUInt16BE(generation & 0xffff, 2);
  block.writeUInt16BE(calib & 0xffff, 4);
  block.writeUInt32BE(number >>> 0, 6);
  block.writeUInt32BE(tick >>> 0, 10);
  block.writeUInt16BE(tickStepMs & 0xffff, 14);
  block.writeUInt8(channels, 16);
  block.writeUInt8(rows.length, 17);
  let offset = header;
  for (const row of rows) {
    for (const value of row) {
      block.writeInt16BE(value, offset);
      offset += 2;
    }
  }
  return block;
}
