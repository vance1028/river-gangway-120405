// 量尺证据。值班员带物理量尺在泊位测 riseMm / gapMm，覆盖某段区间。
// 记录可有 validThroughMs，但延长适用有三个前提：
//   1. 船仍在同一锁缆位（船号、泊位、未解缆）
//   2. 水位仍在原评估界限内（rise 加上水位涨幅不超过等级上限）
//   3. 量尺自身的实测区间仍然成立（不能倒填到 receivedMs 之前或之后）
// 发生时序：量尺可延迟录入（receivedMs 晚于实测），证据只对应所测船位与
// 范围。人工量尺复核后，服务要区分：
//   - asMeasured：当初凭量尺证据能够确认的窗口（不受后来复核影响）
//   - current：按复核后当前事实仍可确认的窗口
// 两者可以不同；不能把复核结果倒填回“当初”。

import { intersection, span } from './intervals.mjs';

export class RulerLedger {
  constructor(contract) {
    this.contract = contract;
    this.records = [];
    this.sequence = 0;
  }

  add(frame, { siteMs = null } = {}) {
    const data = frame.data ?? {};
    const intervalMs = data.intervalMs;
    if (!Array.isArray(intervalMs) || intervalMs.length !== 2) return null;
    const [startMs, endMs] = intervalMs.map(Number);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) return null;
    const rise = Number(data.riseMm);
    const gap = Number(data.gapMm);
    if (!Number.isFinite(rise) || !Number.isFinite(gap)) return null;
    const record = {
      id: ++this.sequence,
      berth: String(data.berth ?? ''),
      riseMm: rise,
      gapMm: gap,
      measured: span(startMs, endMs),
      receivedMs: Number.isFinite(data.receivedMs) ? data.receivedMs : (siteMs ?? endMs),
      validThroughMs: Number.isFinite(data.validThroughMs) ? data.validThroughMs : endMs,
      boat: data.boat ?? null,
      device: frame.device ?? null,
      siteMs,
      frame,
    };
    this.records.push(record);
    return record;
  }

  // 只返回 asOfMs 前已送达的记录；录入延迟时不能用还没收到的量尺。
  latest(berth, { asOfMs = Infinity } = {}) {
    return [...this.records].reverse().find((record) => record.berth === berth
      && (!Number.isFinite(record.receivedMs) || record.receivedMs <= asOfMs)) ?? null;
  }

  forBerth(berth) {
    return this.records.filter((record) => record.berth === berth);
  }

  // 计算一条量尺的有效适用时段。
  // isStillMoored(record, ms) 判定某时刻是否仍在同一锁缆位；water 用于延长
  // 时对水位设界；grade 用来算水位还能涨多少。
  applicable(record, { isStillMoored = () => true, water = null, grade = null, fromMs = null, toMs = Infinity, asOfMs = Infinity } = {}) {
    const measured = record.measured;
    const limitMs = Math.max(record.validThroughMs ?? measured.endMs, measured.endMs);
    const through = span(measured.startMs, limitMs);
    const baseWater = water ? water.baseFor(measured, { asOfMs }) : null;
    const slack = grade ? grade.maxRiseMm - record.riseMm : null;
    let spans = [through];
    let waterRejected = [];
    if (water && Number.isFinite(baseWater) && Number.isFinite(slack)) {
      const admissible = water.admissible(measured.startMs, limitMs, baseWater, slack, { asOfMs });
      spans = admissible.spans;
      waterRejected = admissible.rejected;
    }
    // 结论还要同时满足“仍在锁缆位”：把每个候选段再按 isStillMoored 切。
    const mooredSpans = [];
    for (const candidate of spans) {
      const piece = intersection(candidate, span(
        fromMs ?? Math.max(candidate.startMs, measured.startMs),
        toMs,
      ));
      if (!piece) continue;
      const still = isStillMoored(record, piece);
      if (still) mooredSpans.push(piece);
    }
    return {
      record,
      spans: mooredSpans,
      through,
      baseWaterMm: baseWater,
      waterSlackMm: Number.isFinite(slack) ? Math.round(slack * 10) / 10 : null,
      waterRejected,
      limitedBy: !mooredSpans.length
        ? 'mooring-or-window'
        : (waterRejected.some((piece) => piece.endMs > mooredSpans[mooredSpans.length - 1].endMs) ? 'water-outside-bounds' : null),
    };
  }

  snapshot() {
    return this.records.map((record) => ({
      id: record.id,
      berth: record.berth,
      riseMm: record.riseMm,
      gapMm: record.gapMm,
      measured: record.measured,
      receivedMs: record.receivedMs,
      validThroughMs: record.validThroughMs,
    }));
  }
}
