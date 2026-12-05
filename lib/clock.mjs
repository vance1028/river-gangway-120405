// 现场三处时钟。
//
// 现场资料里的 tickMs / intervalMs 已按接线台登记的现场时基给出（见 README：
// “各数据时段使用从现场时基起算的毫秒”），因此默认不再二次换算。
// 真正另有本地时钟的是：
//   - 西泊测距盒：块头 tick 是设备本地 32 位时钟，须用 /register 的锚点
//     （现场时刻, 本地 tick, 不确定度）换算，锚点不确定度取 shore 偏差。
//   - 三类设备之间的固定偏差 clockSkewMs 用于配对判据与仪表锚点，不用于
//     改写已按现场时基登记的时段。
//
// 因此本模块只做两件事：给设备类归类、在明确需要时做设备本地 <-> 现场
// 换算。默认 ingest 不调用任何偏差换算，避免把现场时基读数再挪一次。

export const CLOCK_CLASS = Object.freeze({
  range: 'shore',
  level: 'shore',
  meter: 'shore',
  moor: 'boat',
  draft: 'boat',
  ramp: 'ramp',
  gangway: 'ramp',
});

export class SiteClock {
  constructor(skewMs = {}, { pairingToleranceMs = 800 } = {}) {
    this.skewMs = {
      shore: Number(skewMs.shore ?? 0),
      boat: Number(skewMs.boat ?? 0),
      ramp: Number(skewMs.ramp ?? 0),
    };
    this.pairingToleranceMs = Number(pairingToleranceMs);
  }

  classOf(frame) {
    const kind = frame?.kind ?? 'operator';
    if (CLOCK_CLASS[kind]) return CLOCK_CLASS[kind];
    if (String(frame?.device ?? '').startsWith('gangway')) return 'ramp';
    return 'desk';
  }

  skewFor(cls) {
    return cls === 'shore' || cls === 'boat' || cls === 'ramp' ? this.skewMs[cls] : 0;
  }

  toSite(cls, stamp) {
    if (!Number.isFinite(stamp)) return null;
    return Number(stamp) - this.skewFor(cls);
  }

  toDevice(cls, siteMs) {
    if (!Number.isFinite(siteMs)) return null;
    return Number(siteMs) + this.skewFor(cls);
  }

  // 报文里的现场时刻。tickMs 已是现场时基；ruler 的 receivedMs 亦然。
  frameSiteMs(frame) {
    const data = frame?.data ?? {};
    if (Number.isFinite(data.tickMs)) return Number(data.tickMs);
    if (Number.isFinite(data.receivedMs)) return Number(data.receivedMs);
    return null;
  }

  // 两端观测是否可能指同一现场瞬间。余量只用于“可能配对”，不用于定性。
  withinPairing(aMs, bMs) {
    if (!Number.isFinite(aMs) || !Number.isFinite(bMs)) return false;
    return Math.abs(aMs - bMs) <= this.pairingToleranceMs;
  }

  // 仪表锚点的不确定度：岸侧时钟相对现场事件时钟的固定偏差。
  get meterUncertaintyMs() {
    return Math.abs(this.skewMs.shore);
  }
}
