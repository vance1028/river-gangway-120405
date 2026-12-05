// 水位曲线。潮位计换 epoch（回零）后按 contract.waterDatumMm 把读数还原到
// 同一岸侧基准；datumWell 只说明井位，不是基准。每条 level 记录的
// intervalMs 是这条读数可能适用的现场时段，前闭后开；相邻读数在边界上
// 重叠时，某时刻可能有多个取值，按最不利者判定，并同时保留最有利结论。
//
// 浪涌是短时、与相邻读数明显偏离的段。它不改写船位、不否定已确立窗口；
// 服务把浪涌保留成值班员可见的备注，并在“可证明窗口”里按取值切分。
// 水位读数换到现场时基：tide 与 shore 类时钟一致，intervalMs 已按现场时基登记。

import { cleave, intersection, merge, span, subtract } from './intervals.mjs';

export const DEFAULT_SURGE = Object.freeze({
  thresholdMm: 45,
  maxDurationMs: 12000,
});

export function datumFor(contract, sample) {
  const table = contract.waterDatumMm ?? {};
  if (sample.epoch !== undefined && table[sample.epoch] !== undefined) return Number(table[sample.epoch]);
  if (sample.datumWell !== undefined && table[sample.datumWell] !== undefined) return Number(table[sample.datumWell]);
  return 0;
}

export class WaterLedger {
  constructor(contract, { surge = DEFAULT_SURGE } = {}) {
    this.contract = contract;
    this.surgeSpec = { ...DEFAULT_SURGE, ...surge };
    this.samples = [];
    this.notes = [];
    this.sequence = 0;
    this.epochChanges = [];
    this.previousEpoch = null;
  }

  add(sample, { frame = null, siteMs = null } = {}) {
    const intervalMs = sample.intervalMs;
    if (!Array.isArray(intervalMs) || intervalMs.length !== 2) return null;
    const [startMs, endMs] = intervalMs.map(Number);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) return null;
    const readingMm = Number(sample.readingMm);
    if (!Number.isFinite(readingMm)) return null;
    const datumMm = datumFor(this.contract, sample);
    const epoch = sample.epoch ?? null;
    const item = {
      id: ++this.sequence,
      epoch,
      datumWell: sample.datumWell ?? null,
      readingMm,
      datumMm,
      valueMm: readingMm + datumMm,
      startMs,
      endMs,
      device: frame?.device ?? null,
      siteMs,
      surge: false,
      note: null,
    };
    if (this.previousEpoch !== null && epoch !== this.previousEpoch) {
      const change = {
        kind: 'water-epoch-change',
        from: this.previousEpoch,
        to: epoch,
        datumFromMm: datumFor(this.contract, { epoch: this.previousEpoch }),
        datumToMm: datumMm,
        atMs: startMs,
        text: `潮位计回零到 ${epoch}，基准由 ${datumFor(this.contract, { epoch: this.previousEpoch })} mm 变为 ${datumMm} mm；已还原到同一岸侧基准`,
      };
      this.epochChanges.push(change);
      this.notes.push(change);
    }
    this.previousEpoch = epoch;
    this.samples.push(item);
    this.samples.sort((a, b) => a.startMs - b.startMs || a.id - b.id);
    this.detectSurge(item);
    return item;
  }

  detectSurge(item) {
    const duration = item.endMs - item.startMs;
    if (duration > this.surgeSpec.maxDurationMs) return;
    const neighbours = this.samples
      .filter((other) => other !== item && other.startMs < item.endMs && item.startMs < other.endMs);
    // 若有其他读数在同一时段内覆盖，则比较同段内的取值；短时浪涌通常
    // 落在长读数的覆盖范围内。
    const comparisonSet = neighbours.length
      ? neighbours
      : this.samples.filter((other) => other !== item && (other.endMs <= item.startMs || other.startMs >= item.endMs));
    if (!comparisonSet.length) return;
    const deviation = Math.min(...comparisonSet.map((other) => Math.abs(item.valueMm - other.valueMm)));
    if (deviation < this.surgeSpec.thresholdMm) return;
    item.surge = true;
    item.surgeDeviationMm = deviation;
    item.note = {
      kind: 'surge',
      sampleId: item.id,
      valueMm: item.valueMm,
      deviationMm: deviation,
      span: span(item.startMs, item.endMs),
      text: `短时浪涌：水位 ${item.valueMm} mm，较相邻读数偏离 ${deviation} mm；保留给值班员，不据此改写已确认窗口`,
    };
    this.notes.push(item.note);
  }

  knownBy(asOfMs) {
    if (!Number.isFinite(asOfMs)) return this.samples;
    return this.samples.filter((item) => item.startMs <= asOfMs);
  }

  possibleAt(ms, { asOfMs = Infinity } = {}) {
    const hit = this.knownBy(asOfMs).filter((item) => item.startMs <= ms && ms < item.endMs);
    if (!hit.length) return { covered: false, values: [], minMm: null, maxMm: null, surge: false };
    const values = hit.map((item) => item.valueMm);
    return {
      covered: true,
      values,
      minMm: Math.min(...values),
      maxMm: Math.max(...values),
      surge: hit.some((item) => item.surge),
    };
  }

  valuesIn(windowSpan, { asOfMs = Infinity } = {}) {
    const hit = this.knownBy(asOfMs).filter((item) => item.startMs < windowSpan.endMs && windowSpan.startMs < item.endMs);
    if (!hit.length) return { covered: false, values: [], minMm: null, maxMm: null };
    const values = hit.map((item) => item.valueMm);
    return { covered: true, values, minMm: Math.min(...values), maxMm: Math.max(...values) };
  }

  coverage(windowSpan, { asOfMs = Infinity } = {}) {
    return cleave(windowSpan, this.knownBy(asOfMs).map((item) => span(item.startMs, item.endMs)));
  }

  // 量尺延长适用的边界：水位不得超过基准 + slack。返回被覆盖且落在边界内
  // 的时段，同时记录在边界外的时段（用于说明延长为何止于这里）。
  // 量尺的 validThrough 是值班员对“水位仍在原评估界限内”的延长承诺。
  // 因此延长段本身成立，只有落在延长段里的水位观测超界才把它截短；
  // 没有覆盖的时段不因为“没读到”而作废。若完全没有可锚定的基准，返回空。
  admissible(fromMs, throughMs, baseMm, slackMm, { asOfMs = Infinity } = {}) {
    if (!Number.isFinite(baseMm) || !Number.isFinite(slackMm)) return { spans: [], rejected: [] };
    const low = baseMm - slackMm;
    const high = baseMm + slackMm;
    const rejected = [];
    for (const item of this.knownBy(asOfMs)) {
      const piece = intersection(span(item.startMs, item.endMs), span(fromMs, throughMs));
      if (!piece) continue;
      if (item.valueMm < low || item.valueMm > high) {
        rejected.push({ ...piece, valueMm: item.valueMm, surge: item.surge });
      }
    }
    let allowed = [span(fromMs, throughMs)];
    for (const cut of rejected) {
      allowed = allowed.flatMap((piece) => subtract(piece, cut));
    }
    return { spans: merge(allowed), rejected };
  }

  baseFor(measured, { asOfMs = Infinity } = {}) {
    const values = this.knownBy(asOfMs)
      .filter((item) => item.startMs <= measured.startMs && item.endMs >= measured.endMs)
      .map((item) => item.valueMm);
    return values.length ? Math.min(...values) : null;
  }

  surges() {
    return this.samples.filter((item) => item.surge).map((item) => ({
      startMs: item.startMs,
      endMs: item.endMs,
      valueMm: item.valueMm,
      deviationMm: item.surgeDeviationMm,
    }));
  }

  notesFor(windowSpan) {
    return this.notes.filter((note) => note.span
      ? note.span.startMs < windowSpan.endMs && windowSpan.startMs < note.span.endMs
      : note.atMs !== undefined && windowSpan.startMs <= note.atMs && note.atMs < windowSpan.endMs);
  }

  snapshot() {
    return {
      samples: this.samples.map((item) => ({
        id: item.id,
        epoch: item.epoch,
        datumWell: item.datumWell,
        readingMm: item.readingMm,
        datumMm: item.datumMm,
        valueMm: item.valueMm,
        startMs: item.startMs,
        endMs: item.endMs,
        surge: item.surge,
      })),
      epochChanges: this.epochChanges,
      surges: this.surges(),
      notes: this.notes,
    };
  }
}

// 水位随时间线性的上/下界插值。用于“读数只有时间范围时”判断一个窗口内
// 水位可能取到的极值，而不是把单条读数当成整段恒定。
// samplesForWindow 返回在该窗口内有覆盖的读数；按读数中心时刻排序。
export function waterEnvelope(ledger, windowSpan) {
  const hit = ledger.samples.filter((item) => item.startMs < windowSpan.endMs && windowSpan.startMs < item.endMs);
  const within = hit.length ? hit : ledger.samples.filter((item) => item.startMs <= windowSpan.startMs);
  if (!within.length) return { covered: false, minMm: null, maxMm: null, entries: [] };
  const entries = [...hit].sort((a, b) => a.startMs - b.startMs);
  return {
    covered: true,
    entries,
    minMm: Math.min(...entries.map((item) => item.valueMm)),
    maxMm: Math.max(...entries.map((item) => item.valueMm)),
  };
}
