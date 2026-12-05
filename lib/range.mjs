// 岸侧测距回波。回波本身只说明“航道方向某处有反射面”，不能说明是本班船。
// 服务把每一帧与同时刻的独立事实并置：
//   - 实锁缆（moor，另有时钟）
//   - 船端吃水回传（同一 boat 的记录，配对余量内）
//   - 踏板端点读数（ramp / 测距盒通道 2）
//   - 人工量尺（只覆盖所测泊位与时段）
// 结论只有四类：本班船、航道来船、浪涌、尚不能确认。单凭一次偶然回波
// 不能当成靠岸；读头在线状态也不能翻译另一端的结果。

import { span } from './intervals.mjs';

export const ECHO = Object.freeze({
  MOORED: 'moored-boat',
  INBOUND: 'inbound-traffic',
  SURGE: 'surge',
  UNCONFIRMED: 'unconfirmed',
  NO_RETURN: 'no-return',
});

export class RangeLedger {
  constructor(clock, { toleranceMm = 25 } = {}) {
    this.clock = clock;
    this.toleranceMm = toleranceMm;
    this.events = [];
    this.sequence = 0;
  }

  add(frame, { siteMs = null, water = null, mooring = null, ruler = null } = {}) {
    const data = frame.data ?? {};
    if (!data.berth || !Number.isFinite(Number(data.rangeMm))) return null;
    const siteT = Number.isFinite(siteMs) ? siteMs : this.clock.frameSiteMs(frame);
    const rangeMm = Number(data.rangeMm);
    const event = {
      id: ++this.sequence,
      berth: data.berth,
      rangeMm,
      targetHint: data.targetHint ?? null,
      device: frame.device ?? null,
      tickMs: Number.isFinite(data.tickMs) ? data.tickMs : null,
      siteMs: siteT,
      echo: null,
      confirmed: false,
      reason: null,
      paired: {},
    };
    this.events.push(event);
    this.events.sort((a, b) => (a.siteMs ?? Infinity) - (b.siteMs ?? Infinity) || a.id - b.id);
    this.classify(event, { water, mooring, ruler });
    return event;
  }

  // 事后补充独立事实后重新解释（用于服务在事实晚到时的复核）。
  reclassify(event, { water = null, mooring = null, ruler = null } = {}) {
    this.classify(event, { water, mooring, ruler });
    return event;
  }

  classify(event, { water = null, mooring = null, ruler = null } = {}) {
    const berth = event.berth;
    const atMs = event.siteMs;
    const rulerRecord = ruler?.latest(berth) ?? null;
    const gapReference = rulerRecord && rulerRecord.measured.startMs <= atMs && atMs < Math.max(rulerRecord.validThroughMs, rulerRecord.measured.endMs)
      ? rulerRecord.gapMm : null;
    const lock = mooring ? mooring.latestAt(berth, atMs) : null;
    const waterAt = water ? water.possibleAt(atMs) : null;
    const surge = Boolean(waterAt?.surge);
    event.paired = {
      rulerGapMm: gapReference,
      lockedBoat: lock?.boat ?? null,
      locked: Boolean(lock?.locked),
      surge,
      targetHint: event.targetHint,
    };
    if (event.rangeMm < 0) {
      event.echo = ECHO.NO_RETURN;
      event.reason = 'negative-return';
      return event;
    }
    const agree = Number.isFinite(gapReference) && Math.abs(event.rangeMm - gapReference) <= this.toleranceMm;
    if (event.targetHint === 'moving') {
      event.echo = ECHO.INBOUND;
      event.reason = 'target-marked-moving';
      return event;
    }
    if (surge && !agree) {
      event.echo = ECHO.SURGE;
      event.reason = 'water-surge-without-agreeing-gap';
      return event;
    }
    if (lock?.locked && agree) {
      event.echo = ECHO.MOORED;
      event.confirmed = true;
      event.reason = 'locked-and-gap-agrees';
      return event;
    }
    if (lock?.locked && !agree && Number.isFinite(gapReference)) {
      event.echo = ECHO.UNCONFIRMED;
      event.reason = 'locked-but-gap-disagrees';
      return event;
    }
    if (lock?.locked) {
      // 有锁缆但没有可比的间隙来源：只能记为待确认，不能凭这一帧定性。
      event.echo = ECHO.UNCONFIRMED;
      event.reason = 'no-independent-gap-to-confirm';
      return event;
    }
    event.echo = ECHO.UNCONFIRMED;
    event.reason = 'no-lock-no-independent-fact';
    return event;
  }

  // 某泊位在某时段的回波事实摘要；unconfirmed 的比例要能被值班员看到。
  summary(berth, windowSpan) {
    const rows = this.events.filter((event) => event.berth === berth
      && event.siteMs !== null
      && windowSpan.startMs <= event.siteMs
      && event.siteMs < windowSpan.endMs);
    const counts = {};
    for (const row of rows) counts[row.echo] = (counts[row.echo] ?? 0) + 1;
    return {
      berth,
      counts,
      confirmed: rows.filter((row) => row.confirmed).length,
      rows,
    };
  }

  // 确认本班船最近的时刻；没有就返回 null。
  lastMooredAt(berth, boat) {
    const rows = this.events.filter((event) => event.berth === berth
      && event.echo === ECHO.MOORED
      && event.paired.lockedBoat === boat);
    if (!rows.length) return null;
    return rows[rows.length - 1].siteMs;
  }

  // 回波能否独立支撑间隙：只有满足容差并与量尺一致时才算。
  gapEvidence(berth, fromMs, toMs) {
    return this.events
      .filter((event) => event.berth === berth
        && event.echo === ECHO.MOORED
        && event.siteMs !== null
        && fromMs <= event.siteMs && event.siteMs < toMs
        && Number.isFinite(event.paired.rulerGapMm))
      .map((event) => span(event.siteMs, event.siteMs + 1));
  }
}

export function describeEcho(echo) {
  return ({
    [ECHO.MOORED]: '本班船体',
    [ECHO.INBOUND]: '航道来船',
    [ECHO.SURGE]: '浪涌',
    [ECHO.UNCONFIRMED]: '尚不能确认',
    [ECHO.NO_RETURN]: '无回波',
  })[echo] ?? echo;
}
