// 系缆与船端事实。实锁缆来自独立接线台，偶然回波不能代替它。
// 一个泊位的“本班船”成立条件：
//   - 最近的 moor 记录 locked === true
//   - 该记录的 boat 就是请求里的船
//   - 该泊位在 moor 之后没有另一条船的新 moor 记录
// 系缆打开（locked=false）立即结束本班船在该泊位的有效性。
// 吃水读数随船端时钟到达，是“同一船体仍在”的旁证，不能替代锁缆。
// 单条偶然回波（range 命中航道来船）没有配套 moor，不能当成本班已锁。

import { span } from './intervals.mjs';

export class MoorLedger {
  constructor(clock, { pairingToleranceMs = 800 } = {}) {
    this.clock = clock;
    this.pairingToleranceMs = pairingToleranceMs;
    this.events = [];
    this.sequence = 0;
  }

  add(frame, { siteMs = null } = {}) {
    const data = frame.data ?? {};
    if (!data.berth || !data.boat) return null;
    const siteT = Number.isFinite(siteMs) ? siteMs : this.clock.frameSiteMs(frame);
    const event = {
      id: ++this.sequence,
      berth: data.berth,
      boat: data.boat,
      locked: data.locked === true,
      draftMm: Number.isFinite(data.draftMm) ? data.draftMm : null,
      device: frame.device ?? null,
      tickMs: Number.isFinite(data.tickMs) ? data.tickMs : null,
      siteMs: siteT,
      cls: this.clock.classOf(frame),
    };
    this.events.push(event);
    this.events.sort((a, b) => (a.siteMs ?? Infinity) - (b.siteMs ?? Infinity) || a.id - b.id);
    return event;
  }

  // 指定泊位、指定船在给定现场时刻的锁定事实；锁定后的锁缆起点。
  lockAt(berth, boat, atMs = Infinity) {
    let locked = null;
    for (const event of this.events) {
      if (event.berth !== berth) continue;
      const when = event.siteMs ?? Infinity;
      if (when > atMs) break;
      if (event.boat === boat && event.locked) locked = { ...event, sinceMs: when };
      else locked = null;
    }
    return locked;
  }

  latestAt(berth, atMs = Infinity) {
    let latest = null;
    for (const event of this.events) {
      if (event.berth !== berth) continue;
      if ((event.siteMs ?? Infinity) > atMs) break;
      latest = event;
    }
    return latest;
  }

  // 船端吃水回传：在某现场时段内是否有该船的吃水读数，以及是否都能配到
  // 某个锁缆事实附近（配对余量内）。返回旁证而不是最终结论。
  draftWitness(boat, fromMs, toMs) {
    const rows = this.events
      .filter((event) => event.boat === boat && Number.isFinite(event.draftMm))
      .filter((event) => (event.siteMs ?? Infinity) >= fromMs && (event.siteMs ?? Infinity) <= toMs);
    return rows.map((event) => {
      const locks = this.events.filter((other) => other.berth === event.berth
        && other.boat === boat && other.locked
        && this.clock.withinPairing(other.siteMs, event.siteMs));
      return { event, pairedWith: locks.map((lock) => lock.id) };
    });
  }

  // 一条船在泊位的有效系缆时段：locked=true 起，至该泊位出现下一事实为止。
  lockedSpans(berth, boat, uptoMs = Infinity) {
    const spans = [];
    let openedAt = null;
    for (const event of this.events) {
      if (event.berth !== berth) continue;
      const when = Math.min(event.siteMs ?? Infinity, uptoMs);
      if (event.boat === boat && event.locked) {
        if (openedAt === null) openedAt = when;
      } else if (openedAt !== null) {
        spans.push(span(openedAt, when));
        openedAt = null;
      }
    }
    if (openedAt !== null) spans.push(span(openedAt, uptoMs));
    return spans.filter((item) => item.startMs < item.endMs);
  }

  snapshot() {
    return this.events.map((event) => ({
      id: event.id,
      berth: event.berth,
      boat: event.boat,
      locked: event.locked,
      draftMm: event.draftMm,
      siteMs: event.siteMs,
    }));
  }
}
