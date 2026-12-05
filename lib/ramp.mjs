// 可调踏板（登船梯）事实。
//
// 两条铁律（对设备行为的直接翻译）：
//   1. 202 受理不等于轨道已腾出；只有 applied / 实际到位才算可用。
//   2. 一旦独立踏板端实收移位指令，行程必须走到目标泊位并完成定位确证，
//      才可再次变更（canRetargetInMotion=false 时不接受途改）。
//
// ramp 帧（end/locked/acceptedMove/tickMs）是现场对设备状态的登记：
//   - end=east/west 且 locked=true：已到位并锁定，可作为该泊位通行路径。
//   - end=track 且 acceptedMove=west：已受理移位，但仍在轨道上。
// 事件按现场时基排序；查询“某时刻的状态”时只回放不晚于该时刻的事件。
//
// 计划期时间预算：
//   - 移位 moveMs 取契约 moveMs 区间上界（最保守），若设备资料给出各挡位
//     的实测 durationMs，则优先用对应值。
//   - 到位后还要 settleMs 的定位确证；实际 locked 事件到达时，以实际时刻
//     为准，不再叠加预算。
// 断线不代表踏板停止：已受理的行程仍可能继续推进，因此独立路径的许可
// 与轨道许可必须分开处理。

import { span } from './intervals.mjs';

export class RampLedger {
  constructor(contract, { actuator = null, initialState = null } = {}) {
    const gangway = contract.gangway ?? {};
    this.defaultMoveMs = Array.isArray(gangway.moveMs)
      ? Math.max(...gangway.moveMs.map(Number))
      : Number(gangway.moveMs ?? 27000);
    this.actuatorMoveMs = {};
    if (actuator?.commands) {
      for (const [key, command] of Object.entries(actuator.commands)) {
        if (Number.isFinite(command.durationMs)) this.actuatorMoveMs[key] = command.durationMs;
      }
    }
    this.settleMs = Number(gangway.settleMs ?? 0);
    this.canRetarget = gangway.canRetargetInMotion === true;
    this.fromBerth = gangway.fromBerth ?? initialState?.location ?? 'east';
    this.initial = {
      location: this.fromBerth,
      locked: true,
      moving: null,
      settledAtMs: 0,
      atMs: 0,
    };
    this.events = [];
    this.sequence = 0;
  }

  moveMsFor(berth) {
    return this.actuatorMoveMs[berth] ?? this.defaultMoveMs;
  }

  add(frame, { siteMs = null } = {}) {
    const data = frame.data ?? {};
    const siteT = Number.isFinite(siteMs) ? siteMs : null;
    if (siteT === null) return null;
    const event = {
      id: ++this.sequence,
      end: data.end ?? null,
      locked: data.locked === true,
      acceptedMove: data.acceptedMove ?? null,
      device: frame.device ?? null,
      tickMs: Number.isFinite(data.tickMs) ? data.tickMs : null,
      siteMs: siteT,
    };
    this.events.push(event);
    this.events.sort((a, b) => a.siteMs - b.siteMs || a.id - b.id);
    return event;
  }

  // 回放不晚于 atMs 的事件，得到该时刻的踏板状态。
  stateAt(atMs = Infinity) {
    let state = { ...this.initial };
    for (const event of this.events) {
      if (event.siteMs > atMs) break;
      const next = { ...state, atMs: event.siteMs };
      if (event.acceptedMove) {
        next.moving = {
          to: event.acceptedMove,
          acceptedMs: event.siteMs,
          // planMove 的保守预算取契约上界，而不是执行器的实测时长，避免
          // 计划把“最快”当成保证。实际到达由 locked 事件钉住。
          arrivesByMs: event.siteMs + this.defaultMoveMs,
          confirmByMs: event.siteMs + this.defaultMoveMs + this.settleMs,
        };
        next.location = event.end === 'track' ? 'track' : (event.end ?? next.location);
        next.locked = event.end === 'track' ? false : event.locked;
      } else if (event.end === 'track') {
        next.location = 'track';
        next.locked = false;
        next.moving = null;
        next.settledAtMs = null;
      } else if (event.end) {
        next.location = event.end;
        next.locked = event.locked;
        next.moving = next.moving && next.moving.to === event.end ? null : next.moving;
        next.settledAtMs = event.locked ? event.siteMs : null;
      }
      state = next;
    }
    return state;
  }

  // 从某时刻把踏板调到 berth 的可行性与时间线。
  // state 可显式给入（排程时使用虚拟状态），否则按 atMs 回放。
  planMove(berth, atMs, { state = null } = {}) {
    if (!Number.isFinite(atMs)) return { feasible: false, reason: 'unknown-time', atMs };
    const current = state ?? this.stateAt(atMs);
    const moveMs = this.moveMsFor(berth);
    const settleMs = this.settleMs;

    const usableHere = current.location === berth && current.locked && !current.moving;
    if (usableHere) {
      return {
        feasible: true,
        alreadyThere: true,
        inMotionToTarget: false,
        atMs,
        commandAtMs: null,
        arriveByMs: null,
        serviceFromMs: Math.max(atMs, current.settledAtMs ?? 0),
        moveMs: 0,
        settleMs: 0,
        blockedBy: null,
      };
    }

    if (current.moving?.to === berth) {
      const arrive = current.moving.arrivesByMs;
      return {
        feasible: true,
        alreadyThere: false,
        inMotionToTarget: true,
        atMs,
        commandAtMs: current.moving.acceptedMs,
        arriveByMs: arrive,
        serviceFromMs: Math.max(atMs, current.moving.confirmByMs),
        moveMs,
        settleMs,
        blockedBy: null,
      };
    }

    let commandAtMs = atMs;
    let blockedBy = null;
    if (current.moving) {
      if (!this.canRetarget) {
        blockedBy = `moving-to-${current.moving.to}`;
        commandAtMs = Math.max(atMs, current.moving.confirmByMs);
      } else {
        blockedBy = null;
        commandAtMs = atMs;
      }
    }
    const arriveByMs = commandAtMs + moveMs;
    const serviceFromMs = arriveByMs + settleMs;
    return {
      feasible: true,
      alreadyThere: false,
      inMotionToTarget: false,
      atMs,
      commandAtMs,
      arriveByMs,
      serviceFromMs,
      moveMs,
      settleMs,
      blockedBy,
      note: blockedBy ? '踏板仍在上一段行程，须到位并完成定位确证后才能再发' : null,
    };
  }

  // 踏板在某泊位已确证可通行的事件时刻（回放事实）。没有则 null。
  verifiedLockAt(berth, atMs = Infinity) {
    const state = this.stateAt(atMs);
    if (state.location === berth && state.locked) {
      return state.settledAtMs ?? 0;
    }
    return null;
  }

  // 某泊位在 [fromMs, toMs) 内“已确证可通行”的时段，包含初始锁定状态。
  // 任何 acceptedMove 都会结束当前泊位的可通行时段；该事件之后直到真正
  // 到位并锁定，都不能再走这一泊位。
  serviceSpans(berth, { fromMs = 0, toMs = Infinity } = {}) {
    const out = [];
    let openAt = null;
    // 初始状态：契约 fromBerth 已锁，从最早时刻起可用，直到第一条事件。
    const first = this.events[0];
    if (this.initial.location === berth && this.initial.locked) {
      const start = Math.max(fromMs, 0);
      const stop = first ? Math.min(first.siteMs, toMs) : toMs;
      if (start < stop) out.push(span(start, stop));
    }
    for (const event of this.events) {
      if (event.siteMs < fromMs) continue;
      if (event.siteMs > toMs) break;
      const usable = event.end === berth && event.locked && !event.acceptedMove;
      if (usable && openAt === null) openAt = event.siteMs;
      else if (!usable && openAt !== null) {
        out.push(span(openAt, event.siteMs));
        openAt = null;
      }
    }
    if (openAt !== null) out.push(span(openAt, toMs));
    const merged = [];
    for (const piece of out.filter((item) => item.startMs < item.endMs).sort((a, b) => a.startMs - b.startMs)) {
      const last = merged[merged.length - 1];
      if (last && piece.startMs <= last.endMs) last.endMs = Math.max(last.endMs, piece.endMs);
      else merged.push({ startMs: piece.startMs, endMs: piece.endMs });
    }
    return merged;
  }

  // 规划时对该泊位可用性的保守结论：已知事件里，该泊位是否在窗口内
  // 一直可用。若当前不在该泊位，applyPending 表示服务已经知道要发移位；
  // 若不移位而该泊位当前可用，也视为可用。
  availability(berth, windowSpan, atMs = 0, { applyPending = false, state = null } = {}) {
    const spans = this.serviceSpans(berth, { fromMs: atMs, toMs: windowSpan.endMs });
    const clipped = spans
      .map((piece) => ({ startMs: Math.max(piece.startMs, windowSpan.startMs), endMs: Math.min(piece.endMs, windowSpan.endMs) }))
      .filter((piece) => piece.startMs < piece.endMs);
    const merged = [];
    for (const piece of clipped.sort((a, b) => a.startMs - b.startMs)) {
      const last = merged[merged.length - 1];
      if (last && piece.startMs <= last.endMs) last.endMs = Math.max(last.endMs, piece.endMs);
      else merged.push({ ...piece });
    }
    const current = state ?? this.stateAt(atMs);
    const present = current.location === berth && current.locked && !current.moving;
    if (present && !applyPending) return { berth, spans: [windowSpan], full: true, source: 'current-position', departureBoundMs: windowSpan.endMs };
    if (present && applyPending) {
      // 要用这套踏板服务别处：本泊位在移位指令发出前可用。
      const departureBoundMs = atMs;
      const usable = windowSpan.startMs < departureBoundMs;
      return {
        berth, spans: usable ? [{ startMs: windowSpan.startMs, endMs: departureBoundMs }] : [],
        full: false, source: 'departing', departureBoundMs,
      };
    }
    const full = merged.length === 1
      && merged[0].startMs <= windowSpan.startMs && merged[0].endMs >= windowSpan.endMs;
    return {
      berth, spans: merged, full, source: 'planned-facts',
      departureBoundMs: merged.length ? merged[merged.length - 1].endMs : null,
    };
  }

  snapshot(atMs = Infinity) {
    const state = this.stateAt(atMs);
    return {
      state,
      moveBudgetMs: this.defaultMoveMs,
      actuatorMoveMs: this.actuatorMoveMs,
      settleMs: this.settleMs,
      canRetargetInMotion: this.canRetarget,
      events: this.events.filter((event) => event.siteMs <= atMs),
    };
  }
}

// 不依赖轨道的独立路径。踏板断线或仍在移位时仍可发出这类许可。
export function independentPath(berth) {
  return {
    berth,
    kind: 'independent-path',
    trackFree: true,
    text: `泊位 ${berth} 使用不依赖轨道的独立路径；踏板移位或断线不阻塞本许可`,
  };
}
