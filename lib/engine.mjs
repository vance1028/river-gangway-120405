// 值班台核心：把设备事实折成“下一班靠泊与登船时段”的办理结果。
//
// 口径（对现场资料的直接翻译）：
//   - 靠泊需要实锁缆；测距回波只是旁证。来船、浪涌、单帧偶然回波都不能
//     单独确认靠岸，须结合锁缆设备状态与船体回传（吃水）。
//   - 坡度/间隙优先用直接测量（人工量尺、测距盒的间隙与踏板端点通道）；
//     水位只通过高差间接影响，高水位不自动等于不能靠。读数带时段时，
//     最不利与最有利结论都交出来。
//   - 可证明窗口要同时有：系缆、水位覆盖、坡度与间隙、踏板到位。缺一
//     的段落只列候选/待量尺，不写成已确认。
//   - 承诺保持到结束边界；止于登船前的短脉冲不影响其他已确立窗口；
//     延长系缆可能挡住来港船。
//   - 一套踏板在两泊位间调配，计入移位与定位确证；实收移位后必须到位。
//   - 断线且可能仍在移位时，独立路径仍可发许可。
//   - 读头三种后果（已上船/持证候船/不能再走这一泊位）分开保留。

import { SiteClock } from './clock.mjs';
import { WaterLedger } from './water.mjs';
import { RulerLedger } from './ruler.mjs';
import { MoorLedger } from './mooring.mjs';
import { RampLedger, independentPath } from './ramp.mjs';
import { RangeLedger } from './range.mjs';
import { MeterSession } from './meter.mjs';
import { gradeLimits, judge, estimateRiseMm, sillMmFor, slopeDeg } from './grades.mjs';
import {
  span, intersection, merge, subtract, intersectLists, validSpan,
} from './intervals.mjs';

function spanLength(value) {
  return validSpan(value) ? value.endMs - value.startMs : 0;
}

function windowEndOf(candidate) {
  const ends = candidate.windows.map((window) => window.span.endMs);
  return ends.length ? Math.max(...ends) : candidate.target?.endMs ?? 0;
}

export class DeskEngine {
  constructor(contract, { deskRequests = [], actuator = null } = {}) {
    this.contract = contract;
    this.clock = new SiteClock(contract.clockSkewMs);
    this.water = new WaterLedger(contract);
    this.rulers = new RulerLedger(contract);
    this.mooring = new MoorLedger(this.clock);
    this.ramp = new RampLedger(contract, { actuator });
    this.ranges = new RangeLedger(this.clock);
    this.meters = new Map();
    this.requests = deskRequests;
    this.frames = [];
    this.nowMs = null;
    this.commitments = [];
    this.rulersRevision = 0;
    this.meterAnchor = null;
    this.lastRuler = null;
  }

  // ------------------------------------------------------------------ 输入

  ingest(frame) {
    if (!frame || typeof frame !== 'object') throw new Error('报文必须是对象');
    const kind = frame.kind;
    const siteMs = this.clock.frameSiteMs(frame);
    this.frames.push({ frame, siteMs });
    if (Number.isFinite(siteMs)) this.nowMs = this.nowMs === null ? siteMs : Math.max(this.nowMs, siteMs);
    if (kind === 'level') this.water.add(frame.data ?? {}, { frame, siteMs });
    else if (kind === 'ruler') {
      const record = this.rulers.add(frame, { siteMs });
      if (record) {
        this.rulersRevision += 1;
        this.lastRuler = record;
      }
    } else if (kind === 'moor') this.mooring.add(frame, { siteMs });
    else if (kind === 'ramp') this.ramp.add(frame, { siteMs });
    else if (kind === 'range') {
      this.ranges.add(frame, { siteMs, water: this.water, mooring: this.mooring, ruler: this.rulers });
    }
    return this;
  }

  // 测距盒锚点：读回时的现场时刻、本地 tick、不确定度（岸侧偏差）。
  anchorMeter({ siteMs, tick, uncertaintyMs = this.clock.meterUncertaintyMs, generation = null, calib = null, location = 'west' } = {}) {
    this.meterAnchor = { siteMs, tick, uncertaintyMs, location };
    if (generation !== null) {
      const session = this.meterSession(location);
      session.generation = generation;
      session.anchor = this.meterAnchor;
      session.calibration = calib;
    }
    return this.meterAnchor;
  }

  meterSession(key = 'west') {
    if (!this.meters.has(key)) {
      const session = new MeterSession({ anchor: this.meterAnchor });
      session.location = key;
      this.meters.set(key, session);
    }
    return this.meters.get(key);
  }

  addMeterBlocks(key, buffer) {
    const session = this.meterSession(key);
    if (this.meterAnchor) session.anchor = this.meterAnchor;
    return session.addBlocks(buffer);
  }

  // ------------------------------------------------------------------ 事实

  berths() {
    return Object.keys(this.contract.berths ?? {});
  }

  grade(name) {
    return gradeLimits(this.contract, name);
  }

  mooringAt(berth, boat, atMs) {
    const lock = this.mooring.lockAt(berth, boat, atMs);
    return lock && lock.locked ? lock : null;
  }

  mooredThroughout(berth, boat, fromMs, toMs) {
    const lock = this.mooring.lockAt(berth, boat, Math.max(fromMs, 0));
    if (!lock) return null;
    const spans = this.mooring.lockedSpans(berth, boat, toMs);
    const covering = spans.find((piece) => piece.startMs <= fromMs && piece.endMs >= toMs);
    if (!covering) return null;
    return { sinceMs: lock.sinceMs, draftMm: lock.draftMm, boat, lockId: lock.id };
  }

  // ------------------------------------------------------------------ 量尺

  rulerApplicable(record, { berth = record.berth, boat = null, grade = 'wheel', through = Infinity, asOfMs = Infinity } = {}) {
    if (!record) return { spans: [], record: null, limitedBy: 'no-ruler' };
    const limits = this.grade(grade);
    const isStillMoored = (rec, piece) => {
      if (boat) return Boolean(this.mooredThroughout(berth, boat, piece.startMs, piece.endMs));
      const latest = this.mooring.latestAt(berth, piece.startMs);
      return Boolean(latest?.locked);
    };
    return {
      ...this.rulers.applicable(record, {
        isStillMoored, water: this.water, grade: limits, toMs: through, asOfMs,
      }),
      grade,
      maxRiseMm: limits.maxRiseMm,
      maxGapMm: limits.maxGapMm,
    };
  }

  // “当初可确认”：只按量尺自身实测区间，不倒填后续复核。
  rulerAsMeasured(record) {
    return record ? [span(record.measured.startMs, record.measured.endMs)] : [];
  }

  // 复核后“当前仍可确认”的时段与当初实测的差异。
  rulerRevision(record, options = {}) {
    const asMeasured = this.rulerAsMeasured(record);
    const applicable = this.rulerApplicable(record, options);
    return {
      recordId: record?.id ?? null,
      asMeasured,
      current: applicable.spans,
      shortened: asMeasured.filter((piece) => !applicable.spans.some(
        (span2) => span2.startMs <= piece.startMs && span2.endMs >= piece.endMs,
      )),
      extended: applicable.spans.filter((piece) => !asMeasured.some(
        (span2) => span2.startMs <= piece.startMs && span2.endMs >= piece.endMs,
      )),
      waterRejected: applicable.waterRejected ?? [],
      limitedBy: applicable.limitedBy,
      receivedLate: Number.isFinite(record?.receivedMs) ? record.receivedMs > record.measured.endMs : false,
    };
  }

  // ------------------------------------------------------------------ 回波

  echoSummary(berth, windowSpan) {
    return this.ranges.summary(berth, windowSpan);
  }

  // ------------------------------------------------------------------ 候选窗口

  candidateWindows(request, { asOfMs = Infinity } = {}) {
    return request.berths.map((berth) => this.candidateForBerth(request, berth, { asOfMs }));
  }

  candidateForBerth(request, berth, { asOfMs = Infinity } = {}) {
    const { boat, grade, earliestMs, latestMs, lengthMs } = request;
    const limits = this.grade(grade);
    // earliestMs/latestMs 是可接受的登船开始范围，lengthMs 是所需时长；
    // 连续可通行段只有能在范围内放下整段才成窗。
    const searchEnd = latestMs + lengthMs;
    const target = span(earliestMs, searchEnd);
    const deckMm = Number(this.contract.berths[berth]?.deckMm ?? NaN);

    const lock = this.mooring.lockAt(berth, boat, searchEnd);
    const mooredSpans = this.mooring.lockedSpans(berth, boat, searchEnd)
      .map((piece) => intersection(piece, target))
      .filter(Boolean);

    if (!mooredSpans.length) {
      return {
        berth, boat, target, windows: [],
        rejected: [{ reason: 'not-moored-in-window', span: target }],
        evidence: { moored: false, draftMm: null },
        limits,
      };
    }

    const rulerRecord = this.rulers.latest(berth, { asOfMs });
    const rulerStyle = rulerRecord ? this.rulerApplicable(rulerRecord, {
      berth, boat, grade, through: searchEnd, asOfMs,
    }) : null;

    const pieces = [];
    for (const moored of mooredSpans) {
      const rulerInside = rulerStyle?.spans.length ? intersectLists([moored], rulerStyle.spans) : [];
      for (const piece of rulerInside) pieces.push(this.assessByRuler(piece, rulerRecord, limits));
      const outside = rulerStyle?.spans.length
        ? subtract(moored, merge(rulerStyle.spans))
        : [moored];
      for (const piece of outside) pieces.push(...this.assessWithoutRuler(berth, boat, piece, limits, deckMm, asOfMs));
    }

    const windows = [];
    const shortfalls = [];
    const passSpans = merge(pieces.filter((piece) => piece.pass).map((piece) => piece.span));
    for (const piece of passSpans) {
      const chosen = this.fitWindow(piece, earliestMs, latestMs, lengthMs);
      if (chosen) {
        windows.push({
          span: chosen,
          usableSpan: piece,
          startRange: this.startRange(piece, earliestMs, latestMs, lengthMs),
          evidence: this.windowEvidence(berth, boat, chosen, pieces),
          notes: this.water.notesFor(chosen),
          assembled: false,
        });
      } else {
        shortfalls.push({ span: piece, availableMs: spanLength(piece) });
      }
    }

    // 两段达标之间若只夹着 <=3s 的不可通行点，且合并后放得下，可作为窗口
    // 提出，但空档单独列出要求复核。
    for (let i = 0; i + 1 < passSpans.length; i += 1) {
      const a = passSpans[i];
      const b = passSpans[i + 1];
      const gapBetween = span(a.endMs, b.startMs);
      if (spanLength(gapBetween) > 3000) continue;
      const combined = span(a.startMs, b.endMs);
      const chosen = this.fitWindow(combined, earliestMs, latestMs, lengthMs);
      if (!chosen) continue;
      if (!(gapBetween.startMs < chosen.endMs && chosen.startMs < gapBetween.endMs)) continue;
      windows.push({
        span: chosen,
        usableSpan: combined,
        startRange: this.startRange(combined, earliestMs, latestMs, lengthMs),
        assembled: true,
        gapWithinWindow: gapBetween,
        evidence: this.windowEvidence(berth, boat, chosen, pieces),
        notes: [{
          kind: 'assembled-window',
          gapWithinWindow: gapBetween,
          text: `${spanLength(gapBetween)} ms 的待复核空档夹在承诺窗口内，须值班员确认`,
        }],
      });
    }

    const deduped = [];
    for (const item of windows.sort((x, y) => x.span.startMs - y.span.startMs)) {
      const duplicate = deduped.find((existing) => existing.span.startMs <= item.span.startMs
        && existing.span.endMs >= item.span.endMs);
      if (!duplicate) deduped.push(item);
    }

    return {
      berth, boat, target, windows: deduped, limits, shortfalls,
      rejected: pieces.filter((piece) => !piece.pass).map((piece) => ({
        span: piece.span, reason: piece.reason, riseMm: piece.riseMm ?? null,
        gapMm: piece.gapMm ?? null, source: piece.source ?? null,
        provisional: piece.provisional === true,
      })),
      evidence: {
        mooredFrom: lock?.sinceMs ?? null,
        draftMm: lock?.draftMm ?? null,
        ruler: rulerRecord ? {
          id: rulerRecord.id, riseMm: rulerRecord.riseMm, gapMm: rulerRecord.gapMm,
          measured: rulerRecord.measured, validThroughMs: rulerRecord.validThroughMs,
          receivedMs: rulerRecord.receivedMs,
          applicable: rulerStyle?.spans ?? [],
          limitedBy: rulerStyle?.limitedBy ?? null,
        } : null,
        echo: this.echoSummary(berth, target),
        water: this.water.valuesIn(target),
        notes: this.water.notesFor(target),
      },
    };
  }

  fitWindow(piece, earliestMs, latestMs, lengthMs) {
    const startMs = Math.max(piece.startMs, earliestMs);
    const latestStartMs = Math.min(latestMs, piece.endMs - lengthMs);
    if (startMs > latestStartMs) return null;
    return span(startMs, startMs + lengthMs);
  }

  startRange(piece, earliestMs, latestMs, lengthMs) {
    const startMs = Math.max(piece.startMs, earliestMs);
    const latestStartMs = Math.min(latestMs, piece.endMs - lengthMs);
    return span(startMs, latestStartMs);
  }

  assessByRuler(piece, record, limits) {
    const judged = judge({ riseMm: record.riseMm, gapMm: record.gapMm, grade: limits });
    return {
      span: piece,
      pass: judged.ok,
      reason: judged.ok ? null : judged.riseOk === false ? 'rise-over-limit' : 'gap-over-limit',
      riseMm: record.riseMm,
      gapMm: record.gapMm,
      source: 'ruler',
      recordId: record.id,
      slopeDeg: slopeDeg(record.riseMm, Number(this.contract.gangway?.lengthMm ?? 3600)),
      judge: judged,
    };
  }

  assessWithoutRuler(berth, boat, piece, limits, deckMm, asOfMs = Infinity) {
    const direct = this.directMeasures(berth, piece, { asOfMs });
    // 整个登船期间都要维持允许的间隙。测距盒只有零散采样时，即使个别
    // 读数达标，也不能证明整段连续；这类段落只列候选，等量尺或连续采样。
    const gapCoverage = direct.riseMm !== null
      ? this.meterGapCoverage(berth, piece, { asOfMs })
      : { covered: false, gapMm: null };
    const continuous = gapCoverage.covered
      && this.meterRiseCoverage(berth, piece, { asOfMs });
    if (direct.riseMm !== null && direct.gapMm !== null && continuous) {
      const judged = judge({ riseMm: direct.riseMm, gapMm: gapCoverage.gapMm, grade: limits });
      return [{
        span: piece, pass: judged.ok,
        reason: judged.ok ? null : judged.riseOk === false ? 'rise-over-limit' : 'gap-over-limit',
        riseMm: direct.riseMm, gapMm: gapCoverage.gapMm, source: 'meter',
        recordId: direct.id,
        slopeDeg: slopeDeg(direct.riseMm, Number(this.contract.gangway?.lengthMm ?? 3600)),
        judge: judged,
        note: '测距盒在整段连续覆盖，取最不利尺寸',
      }];
    }
    if (direct.riseMm !== null && direct.gapMm !== null) {
      const judged = judge({ riseMm: direct.riseMm, gapMm: direct.gapMm, grade: limits });
      return [{
        span: piece, pass: false,
        provisional: judged.riseOk !== false,
        reason: 'gap-not-covered-throughout',
        riseMm: direct.riseMm, gapMm: direct.gapMm, source: 'meter',
        gapCoverage: gapCoverage.covered,
        judge: judged,
      }];
    }
    if (direct.riseMm !== null) {
      const judged = judge({ riseMm: direct.riseMm, gapMm: null, grade: limits });
      return [{
        span: piece, pass: false, provisional: judged.riseOk !== false,
        reason: judged.riseOk === false ? 'rise-over-limit' : 'gap-requires-measurement',
        riseMm: direct.riseMm, gapMm: null, source: 'meter',
      }];
    }
    const water = this.water.valuesIn(piece, { asOfMs });
    if (water.covered) {
      const sillMm = sillMmFor(this.contract, boat,
        this.mooring.lockAt(berth, boat, piece.endMs)?.draftMm ?? null);
      if (Number.isFinite(sillMm)) {
        const leastFavourable = estimateRiseMm({ waterMm: water.maxMm, deckMm, sillMm });
        const mostFavourable = estimateRiseMm({ waterMm: water.minMm, deckMm, sillMm });
        const worst = judge({ riseMm: leastFavourable, gapMm: null, grade: limits });
        return [{
          span: piece, pass: false,
          provisional: worst.riseOk !== false,
          reason: worst.riseOk === false ? 'estimated-rise-over-limit' : 'gap-requires-measurement',
          riseMm: leastFavourable, riseRangeMm: [mostFavourable, leastFavourable],
          gapMm: null, source: 'estimate',
          waterRangeMm: [water.minMm, water.maxMm],
        }];
      }
    }
    return [{
      span: piece, pass: false, provisional: true,
      reason: !water.covered ? 'water-not-covered' : 'no-direct-measurement',
      riseMm: null, gapMm: null,
    }];
  }

  // 同一仪表的间隙通道是否覆盖整段；覆盖时取该段最不利间隙。
  meterGapCoverage(berth, piece, { asOfMs = Infinity } = {}) {
    const session = [...this.meters.values()].find((item) => item.location === berth && item.samples.length);
    if (!session) return { covered: false, gapMm: null };
    const spans = session.gapCoverageSpans({ fromMs: piece.startMs, toMs: asOfMs === Infinity ? piece.endMs : Math.min(piece.endMs, asOfMs) });
    const covering = spans.find((item) => item.startMs <= piece.startMs && item.endMs >= piece.endMs);
    if (!covering) return { covered: false, gapMm: null };
    const rows = session.samples.filter((sample) => sample.siteMs !== null
      && piece.startMs <= sample.siteMs && sample.siteMs < piece.endMs && sample.gapMm !== null);
    const worst = Math.max(...rows.map((row) => row.gapMm));
    return { covered: true, gapMm: worst, sampleCount: rows.length };
  }

  // 踏板端点读数是否覆盖整段。
  meterRiseCoverage(berth, piece, { asOfMs = Infinity } = {}) {
    const session = [...this.meters.values()].find((item) => item.location === berth && item.samples.length);
    if (!session) return false;
    const toMs = asOfMs === Infinity ? piece.endMs : Math.min(piece.endMs, asOfMs);
    const rows = session.samples.filter((sample) => sample.siteMs !== null
      && sample.riseMm !== null && piece.startMs <= sample.siteMs && sample.siteMs <= toMs);
    if (!rows.length) return false;
    const step = Math.max(360, Math.round(1.5 * (session.lastTickStepMs ?? 240)));
    let previous = rows[0].siteMs;
    if (previous - piece.startMs > step) return false;
    for (const row of rows.slice(1)) {
      if (row.siteMs - previous > step) return false;
      previous = row.siteMs;
    }
    return piece.endMs - previous <= step;
  }

  // 测距盒直接尺寸；只取属于该泊位的仪表。
  directMeasures(berth, piece, { asOfMs = Infinity } = {}) {
    const session = [...this.meters.values()].find((item) => item.location === berth && item.samples.length);
    if (!session) return { riseMm: null, gapMm: null, source: null };
    const rows = session.samples.filter((sample) => sample.siteMs !== null
      && piece.startMs <= sample.siteMs && sample.siteMs < piece.endMs
      && (!Number.isFinite(asOfMs) || asOfMs === Infinity || sample.siteMs <= asOfMs));
    if (!rows.length) return { riseMm: null, gapMm: null, source: null };
    const usable = rows.filter((row) => row.riseMm !== null && row.gapMm !== null);
    if (!usable.length) {
      const riseOnly = rows.filter((row) => row.riseMm !== null);
      if (!riseOnly.length) return { riseMm: null, gapMm: null, source: null };
      const worstRise = riseOnly.reduce((acc, row) => (row.riseMm > acc.riseMm ? row : acc));
      return { riseMm: worstRise.riseMm, gapMm: null, source: 'meter', id: worstRise.id, sampleCount: riseOnly.length };
    }
    const worst = usable.reduce((acc, row) => (
      row.riseMm > acc.riseMm || (row.riseMm === acc.riseMm && row.gapMm > acc.gapMm) ? row : acc
    ));
    return {
      riseMm: worst.riseMm, gapMm: worst.gapMm, source: 'meter', id: worst.id,
      atMs: worst.siteMs, sampleCount: usable.length,
      spansMultiple: usable.some((row) => row.siteMs !== worst.siteMs),
    };
  }

  windowEvidence(berth, boat, piece, pieces) {
    const moored = this.mooredThroughout(berth, boat, piece.startMs, piece.endMs);
    return {
      mooring: moored,
      measurements: pieces.filter((candidate) => candidate.pass
        && candidate.span.startMs < piece.endMs
        && piece.startMs < candidate.span.endMs),
      echo: this.echoSummary(berth, piece),
      water: this.water.valuesIn(piece),
      surges: this.water.surges().filter((surge) => surge.startMs < piece.endMs && piece.startMs < surge.endMs),
    };
  }

  // ------------------------------------------------------------------ 计划

  plan(request, { nowMs = this.nowMs, state = null, asOfMs = null } = {}) {
    const atMs = Number.isFinite(nowMs) ? nowMs : request.earliestMs;
    // 默认只用决策时刻已知的事实；显式 asOfMs 可用于回放/复核。
    const asOf = Number.isFinite(asOfMs) ? asOfMs
      : (Number.isFinite(nowMs) ? nowMs : Infinity);
    const candidates = this.candidateWindows(request, { asOfMs: asOf });
    const options = [];
    for (const candidate of candidates) {
      const move = this.ramp.planMove(candidate.berth, atMs, { state });
      if (!candidate.windows.length) {
        options.push({
          berth: candidate.berth, feasible: false,
          reason: candidate.rejected[0]?.reason ?? 'no-provable-window',
          rejected: candidate.rejected, evidence: candidate.evidence, move,
        });
        continue;
      }
      for (const window of candidate.windows) {
        // 踏板到窗口开始前必须在该泊位确证可用；若事实显示它会先被移走，
        // 这一段也不能算作可承诺窗口。
        const availability = this.ramp.availability(candidate.berth, window.span, atMs);
        if (!availability.full) {
          options.push({
            berth: candidate.berth, requestedWindow: window.span, feasible: false,
            reason: availability.departureBoundMs !== null && availability.departureBoundMs >= window.span.startMs
              ? 'ramp-departs-before-window-end' : 'ramp-unavailable-at-window',
            rampSpans: availability.spans,
            departureBoundMs: availability.departureBoundMs,
            move, evidence: window.evidence,
            assembled: window.assembled ?? false,
            notes: window.notes ?? [],
          });
          continue;
        }
        const serviceFrom = move.feasible ? Math.max(window.span.startMs, move.serviceFromMs) : Infinity;
        const serviceTo = window.span.endMs;
        const reachable = move.feasible && serviceFrom < serviceTo;
        const effective = reachable ? span(serviceFrom, serviceTo) : null;
        const enough = reachable && spanLength(effective) >= request.lengthMs;
        options.push({
          berth: candidate.berth,
          requestedWindow: window.span,
          window: window.span,
          effectiveWindow: effective,
          feasible: enough,
          reason: !move.feasible ? move.reason
            : (!reachable ? 'ramp-not-ready-before-window'
              : (!enough ? 'remaining-window-too-short' : null)),
          move, evidence: window.evidence,
          assembled: window.assembled ?? false,
          gapWithinWindow: window.gapWithinWindow ?? null,
          notes: window.notes ?? [],
        });
      }
    }
    return {
      request, atMs, options,
      feasible: options.filter((option) => option.feasible),
    };
  }

  // 同时办理多个请求：一套踏板按顺序服务，使用虚拟状态推演，不改动实际台账。
  schedule(requests, { nowMs = this.nowMs, asOfMs = null } = {}) {
    const ordered = [...requests].sort((a, b) => a.earliestMs - b.earliestMs);
    const asOf = Number.isFinite(asOfMs) ? asOfMs : (Number.isFinite(nowMs) ? nowMs : Infinity);
    const steps = [];
    // 排程从决策时刻出发：此刻踏板已在事实中的位置，而不是从最早的窗口
    // 倒推。已过去的窗口不会被重新承诺。
    let cursor = Number.isFinite(nowMs) ? nowMs : (ordered[0]?.earliestMs ?? 0);
    let state = this.ramp.stateAt(cursor);
    for (const request of ordered) {
      const candidates = this.candidateWindows(request, { asOfMs: asOf });
      let chosen = null;
      for (const candidate of candidates) {
        if (!candidate.windows.length) continue;
        const moveAt = Math.max(cursor, request.earliestMs);
        const plan = this.ramp.planMove(candidate.berth, moveAt, { state });
        const scheduledAvailability = this.ramp.availability(
          candidate.berth, span(moveAt, windowEndOf(candidate)), moveAt, { state },
        );
        for (const window of candidate.windows) {
          if (Number.isFinite(nowMs) && window.span.endMs <= nowMs) continue;
          if (!scheduledAvailability.full) continue;
          const serviceFrom = plan.feasible ? Math.max(window.span.startMs, plan.serviceFromMs, nowMs ?? 0) : Infinity;
          if (!plan.feasible || serviceFrom >= window.span.endMs) continue;
          const effective = span(serviceFrom, window.span.endMs);
          if (spanLength(effective) < request.lengthMs) continue;
          chosen = {
            request, berth: candidate.berth,
            window: window.span, effectiveWindow: effective,
            commandAtMs: plan.commandAtMs, readyAtMs: plan.serviceFromMs,
            move: plan, assembled: window.assembled ?? false,
          };
          break;
        }
        if (chosen) break;
      }
      if (!chosen) {
        steps.push({ request, feasible: false, reason: 'no-schedulable-window' });
        continue;
      }
      steps.push(chosen);
      cursor = chosen.effectiveWindow.endMs;
      state = {
        location: chosen.berth, locked: true, moving: null,
        settledAtMs: chosen.readyAtMs, atMs: chosen.readyAtMs,
      };
    }
    return {
      steps,
      feasible: steps.every((step) => step.feasible !== false),
      conflicts: steps.filter((step) => step.feasible === false).map((step) => step.request),
    };
  }

  // ------------------------------------------------------------------ 承诺

  commit(request, { berth, windowSpan, notBefore, expires, disposition = 'accepted', slot = null }) {
    const entry = {
      id: this.commitments.length + 1,
      boat: request.boat, grade: request.grade, berth,
      window: span(windowSpan.startMs, windowSpan.endMs),
      notBefore, expires,
      heldThroughMs: expires ?? windowSpan.endMs,
      slot, disposition,
      committedAtMs: this.nowMs,
      rulersRevision: this.rulersRevision,
    };
    this.commitments.push(entry);
    return entry;
  }

  horizons() {
    return [...this.commitments].sort((a, b) => a.heldThroughMs - b.heldThroughMs);
  }

  // 短脉冲：止于登船前的短时扰动，不影响其他已确立窗口。
  shortPulse(pulseSpan, { maxDurationMs = 15000, boardingStartMs = null } = {}) {
    const duration = spanLength(pulseSpan);
    const impacts = [];
    for (const entry of this.commitments) {
      const overlaps = intersection(entry.window, pulseSpan);
      if (!overlaps) continue;
      const endsBefore = pulseSpan.endMs <= (boardingStartMs ?? entry.window.startMs);
      const short = duration <= maxDurationMs;
      impacts.push({
        commitment: entry, overlap: overlaps,
        ignored: short && endsBefore,
        reason: short && endsBefore ? 'short-pulse-before-boarding' : 'affects-established-window',
      });
    }
    return {
      impacts,
      ignoredAll: impacts.every((impact) => impact.ignored),
      affectsAny: impacts.some((impact) => !impact.ignored),
    };
  }

  // 延长系缆：可能挡住正在来港的另一条船。
  extendedMooring({ berth, boat, fromMs = null, extendsToMs, incoming = [] }) {
    const conflicts = [];
    for (const other of incoming) {
      if (other.boat === boat || other.berth !== berth) continue;
      const scope = span(fromMs ?? (other.window?.startMs ?? 0), extendsToMs);
      const clash = other.window ? intersection(other.window, scope) : null;
      if (clash) conflicts.push({
        boat: other.boat, berth, span: clash,
        reason: 'extended-mooring-blocks-incoming',
      });
    }
    return { conflicts, blocksIncoming: conflicts.length > 0 };
  }

  // ------------------------------------------------------------------ 调配

  // 下一艘在两个泊位间调配：只有一套踏板，计入移位和定位确证。
  reallocate({ toBerth, atMs = this.nowMs, windows = [] }) {
    const plan = this.ramp.planMove(toBerth, atMs);
    const reachable = [];
    const lost = [];
    for (const item of windows) {
      if (item.berth !== toBerth) { lost.push({ ...item, reason: 'other-berth-not-served-by-this-move' }); continue; }
      const ready = plan.feasible ? plan.serviceFromMs : Infinity;
      const piece = intersection(item.span, span(ready, Infinity));
      if (piece && spanLength(piece) > 0) reachable.push({ ...item, reachableWindow: piece, readyAtMs: ready });
      else lost.push({ ...item, reason: 'ramp-not-ready-before-window' });
    }
    return {
      plan, reachable, lost,
      text: plan.feasible
        ? `踏板 ${plan.serviceFromMs} ms 后才能服务 ${toBerth}；此前窗口不可用`
        : `踏板当前不能服务 ${toBerth}：${plan.reason}`,
    };
  }

  // ------------------------------------------------------------------ 候补与移位

  // 已具实锁缆但坡度待确认的候补窗口。要说明留在原处会失去哪条接续路径。
  holdingCandidate({ berth, boat, grade, candidateSpan, rulerExpectedAtMs, nextBerth, nextWindow, atMs = this.nowMs }) {
    const limits = this.grade(grade);
    const lock = this.mooring.lockAt(berth, boat, candidateSpan.startMs);
    const now = Number.isFinite(atMs) ? atMs : candidateSpan.startMs;
    const moveNow = this.ramp.planMove(nextBerth, now);
    const moveAfterRuler = this.ramp.planMove(nextBerth, Math.max(now, rulerExpectedAtMs ?? now));
    const catchable = (plan) => {
      if (!plan?.feasible || !nextWindow) return null;
      const readyAt = Math.max(nextWindow.startMs, plan.serviceFromMs);
      const piece = span(readyAt, nextWindow.endMs);
      return spanLength(piece) > 0 ? piece : null;
    };
    const byLeaveNow = catchable(moveNow);
    const byWait = catchable(moveAfterRuler);
    return {
      berth, boat, span: candidateSpan,
      locked: Boolean(lock?.locked),
      provisional: true, canBoardNow: false,
      reason: lock?.locked ? '坡度待确认，可作候补' : '尚无实锁缆',
      limits,
      byLeaveNow: { plan: moveNow, catchable: byLeaveNow },
      byWaitingForRuler: { plan: moveAfterRuler, catchable: byWait },
      // 留在原处等待时失去的接续路径：现在走能赶上、等量尺后赶不上。
      losesIfStay: {
        wouldHaveCaught: byLeaveNow,
        wouldMiss: byWait,
        loses: byLeaveNow !== null && byWait === null,
        text: byLeaveNow !== null && byWait === null
          ? '量尺未到；若留在原处等待，将错过新泊位下一窗口'
          : '留在原处等待不额外失去接续路径',
      },
      // 趁旧泊位量尺仍在途中发移位。
      shiftWhileRulerPending: {
        feasible: Boolean(moveAfterRuler.feasible && byWait),
        commandAtMs: moveAfterRuler.commandAtMs,
        serviceFromMs: moveAfterRuler.serviceFromMs,
        catchable: byWait,
        note: '趁旧泊位量尺仍在途中发移位；须在轨道上走到新泊位并完成定位确证',
      },
    };
  }

  // 候补转正式：踏板实际到位 + 读头核验后才能进船；许可写到对应泊位读头。
  confirmHolding({ holding, atMs, readerVerification, credentialDesk, slot, notBefore, expires }) {
    const lock = this.mooring.lockAt(holding.berth, holding.boat, atMs);
    const ready = this.ramp.planMove(holding.berth, atMs);
    const checks = {
      rampActuallyAtBerth: ready.feasible && ready.alreadyThere === true,
      moored: Boolean(lock?.locked),
      readerVerified: Boolean(readerVerification?.verified),
    };
    if (!checks.rampActuallyAtBerth || !checks.moored || !checks.readerVerified) {
      return {
        admitted: false, checks,
        reason: !checks.rampActuallyAtBerth ? 'ramp-not-actually-at-berth'
          : (!checks.moored ? 'mooring-not-confirmed' : 'reader-not-verified'),
      };
    }
    const from = Math.max(atMs, notBefore ?? atMs);
    const through = expires ?? holding.span.endMs;
    const write = credentialDesk?.write({
      reader: readerVerification.reader,
      slot, location: holding.berth, notBefore: from, expires: through,
    });
    return { admitted: true, checks, berth: holding.berth, slot, notBefore: from, expires: through, write };
  }

  // ------------------------------------------------------------------ 断线与独立路径

  issueWithoutTrack({ berth, boat, slot, windowSpan, credentialDesk, reader }) {
    const path = independentPath(berth);
    const write = credentialDesk?.write({
      reader, slot, location: berth,
      notBefore: windowSpan.startMs, expires: windowSpan.endMs,
    });
    return {
      berth, boat, slot, window: windowSpan, independentPath: path, write,
      note: '踏板断线或仍在移位，本许可走不依赖轨道的独立路径',
    };
  }

  // ------------------------------------------------------------------ 凭据后果

  credentialDisposition(credentialDesk) {
    const disposition = credentialDesk ? credentialDesk.disposition() : { boarded: [], holding: [], excluded: [] };
    return {
      ...disposition,
      meaning: {
        boarded: '读头登记 entered，按已上船处理',
        holding: '凭据仍在有效期但尚未 scan 进入，按持证候船处理',
        excluded: '已撤下或落在窗口外，确定不能再走这一泊位',
      },
    };
  }

  // 凭新测距和终端核验修改路线，保留三类不同后果。
  reviseRoute({ previous, revision, credentialDesk, slot }) {
    const disposition = this.credentialDisposition(credentialDesk);
    const mine = (list) => list.filter((entry) => entry.slot === slot);
    return {
      oldWindow: previous?.window ?? null,
      newWindow: revision?.window ?? null,
      atMs: revision?.atMs ?? null,
      consequences: {
        boardedUnaffected: mine(disposition.boarded).length > 0,
        holdingRerouted: mine(disposition.holding).length > 0,
        excludedAtOldBerth: mine(disposition.excluded).length > 0,
        oldWindowHonouredThroughMs: previous?.expires ?? previous?.window?.endMs ?? null,
        newWindowStartsAtMs: revision?.window?.startMs ?? null,
      },
    };
  }

  verifiedLines(credentialDesk) {
    return credentialDesk ? credentialDesk.linesRendered() : [];
  }

  // 又一笔班船在本次动作之后还能怎样办理。
  nextBoatProspects({ afterMs, request, state = null, asOfMs = afterMs }) {
    const stateAt = state ?? this.ramp.stateAt(afterMs);
    const candidates = this.candidateWindows(request, { asOfMs });
    return {
      afterMs,
      rampState: stateAt,
      candidates: candidates.map((candidate) => ({
        berth: candidate.berth,
        windows: candidate.windows.map((window) => ({
          span: window.span,
          afterMove: this.ramp.planMove(candidate.berth, afterMs, { state: stateAt }),
        })),
        rejected: candidate.rejected,
      })),
    };
  }

  // ------------------------------------------------------------------ 现场通知

  notices({ credentialDesk = null, atMs = this.nowMs } = {}) {
    const ready = [];
    const queued = [];
    const state = this.ramp.stateAt(Number.isFinite(atMs) ? atMs : Infinity);
    for (const entry of this.commitments) {
      const atBerth = state.location === entry.berth && state.locked && !state.moving;
      if (atBerth) {
        ready.push({
          kind: 'boarding-ready', berth: entry.berth, boat: entry.boat, window: entry.window,
          text: `${entry.berth} 泊位踏板已定位并确认，可办理 ${entry.boat} 登船`,
        });
        continue;
      }
      const plan = this.ramp.planMove(entry.berth, Number.isFinite(atMs) ? atMs : entry.window.startMs, { state });
      if (plan.feasible && plan.serviceFromMs < entry.window.endMs) {
        ready.push({
          kind: 'ramp-move', berth: entry.berth, boat: entry.boat,
          commandAtMs: plan.commandAtMs, readyAtMs: plan.serviceFromMs, window: entry.window,
          text: `向 ${entry.berth} 发踏板移位，${plan.serviceFromMs} ms 后可服务`,
        });
      } else {
        queued.push({
          kind: 'not-deliverable', berth: entry.berth, boat: entry.boat,
          reason: plan.reason ?? 'no-provable-window', window: entry.window,
        });
      }
    }
    if (credentialDesk) {
      const disposition = credentialDesk.disposition();
      if (disposition.holding.length) {
        queued.push({
          kind: 'credentials-holding', berth: null,
          slots: disposition.holding.map((item) => item.slot),
          text: '许可已写入读头但尚未 scan 进入，按持证候船办理',
        });
      }
      if (disposition.excluded.length) {
        queued.push({
          kind: 'credentials-excluded', berth: null,
          slots: disposition.excluded.map((item) => item.slot),
          text: '凭据已撤下或落在窗口外，确定不能再走这一泊位',
        });
      }
    }
    return { ready, queued, deliverable: ready.length > 0 };
  }

  // ------------------------------------------------------------------ 台账

  snapshot(credentialDesk = null, { atMs = this.nowMs } = {}) {
    return {
      nowMs: this.nowMs,
      clockSkewMs: this.clock.skewMs,
      water: this.water.snapshot(),
      rulers: this.rulers.snapshot(),
      mooring: this.mooring.snapshot(),
      ramp: this.ramp.snapshot(Number.isFinite(atMs) ? atMs : Infinity),
      ranges: this.ranges.events,
      meters: [...this.meters.entries()].map(([key, session]) => ({
        key, generation: session.generation, calibration: session.calibration,
        samples: session.samples, notes: session.notes,
      })),
      commitments: this.horizons(),
      credentials: credentialDesk ? credentialDesk.linesRendered() : [],
      requests: this.requests,
    };
  }
}

