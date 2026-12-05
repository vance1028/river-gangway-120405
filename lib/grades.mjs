// 登船等级判定。
//
// 现场真正决定能否上船的是踏板与船门之间的高差（rise）和离岸间隙（gap），
// 不是水位高低本身。高水位只是通过高差间接影响判定：水位偏低（船面低于
// 岸面）只要不超过给定上限即可；水面上涨会把 rise 推高，可能顶到上限。
// 因此这里只按登船等级的两条上限判定，并把“水位还可涨多少”单独给出，
// 供量尺延长适用时使用。
//
// rise 的优先来源是直接测量：踏板端采样（通道 2）或人工量尺。没有直接
// 测量时才用契约的岸面高度、船体栏高区间和吃水回传估算。

export function midMm(valueOrRange) {
  if (Number.isFinite(valueOrRange)) return valueOrRange;
  if (!Array.isArray(valueOrRange) || valueOrRange.length !== 2) return null;
  const [low, high] = valueOrRange;
  if (!Number.isFinite(low) || !Number.isFinite(high)) return null;
  return (low + high) / 2;
}

// 无直接测量时的估算：
//   waterMm 是已还原基准的水面高程，sillMm 是船体登船面高出水面的高度。
//   船体登船面 = waterMm + sillMm；rise = 船体登船面 - deckMm。
// 吃水回传若存在，优先用它作为 sill；否则用契约区间的中值。
export function estimateRiseMm({ waterMm, deckMm, sillMm }) {
  if (!Number.isFinite(waterMm) || !Number.isFinite(deckMm) || !Number.isFinite(sillMm)) return null;
  return round1(waterMm + sillMm - deckMm);
}

export function sillMmFor(contract, vesselId, draftMm = null) {
  if (Number.isFinite(draftMm)) return draftMm;
  const vessel = contract.vessels?.[vesselId];
  return midMm(vessel?.sillAboveWaterMm);
}

export function slopeDeg(riseMm, lengthMm) {
  if (!Number.isFinite(riseMm) || !Number.isFinite(lengthMm) || lengthMm <= 0) return null;
  return Math.round((Math.atan2(riseMm, lengthMm) * 180 / Math.PI) * 100) / 100;
}

export function round1(value) {
  return Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
}

export function gradeLimits(contract, grade) {
  const limits = contract.boardingGrades?.[grade];
  return {
    maxRiseMm: Number(limits?.maxRiseMm ?? Infinity),
    maxGapMm: Number(limits?.maxGapMm ?? Infinity),
  };
}

// 单点/量尺判定。只比较上限；gap 与 rise 都必须给出实测值。
export function judge({ riseMm, gapMm, grade }) {
  const rise = Number.isFinite(riseMm) ? riseMm : null;
  const gap = Number.isFinite(gapMm) ? gapMm : null;
  const riseOk = rise === null ? null : rise <= grade.maxRiseMm;
  const gapOk = gap === null ? null : gap <= grade.maxGapMm;
  return {
    riseMm: rise,
    gapMm: gap,
    maxRiseMm: grade.maxRiseMm,
    maxGapMm: grade.maxGapMm,
    riseOk,
    gapOk,
    ok: riseOk === true && gapOk === true,
    headroomMm: rise === null ? null : round1(grade.maxRiseMm - rise),
  };
}

// 当一次读数只对应一个时间范围时，可能对整段成立，也可能只对其中一部分
// 成立。possible 值取最不利（最大）水面高程；同时给出最有利的结论，供
// 值班员区分“完全重合仍可通行”和“只有部分重合可通行”。
export function judgeAtWater({ possibleValuesMm, deckMm, sillMm, gapMm, grade }) {
  const values = possibleValuesMm.filter(Number.isFinite);
  if (!values.length || !Number.isFinite(sillMm) || !Number.isFinite(deckMm) || !Number.isFinite(gapMm)) {
    return { ok: null, reason: 'insufficient-facts' };
  }
  const worstRise = estimateRiseMm({ waterMm: Math.max(...values), deckMm, sillMm });
  const bestRise = estimateRiseMm({ waterMm: Math.min(...values), deckMm, sillMm });
  const worst = judge({ riseMm: worstRise, gapMm, grade });
  const best = judge({ riseMm: bestRise, gapMm, grade });
  return {
    ...worst,
    ok: worst.ok === true,
    bestOk: best.ok === true,
    worstWaterMm: Math.max(...values),
    bestWaterMm: Math.min(...values),
    worstRiseMm: worstRise,
    bestRiseMm: bestRise,
    reason: worst.ok === true ? null : (worst.riseOk === false ? 'rise-over-limit' : 'gap-over-limit'),
  };
}
