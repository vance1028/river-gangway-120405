// 现场事件、时间窗与并集/差集的统一工具。
// 所有时段都是现场时基的 [startMs, endMs)，前闭后开。

export function span(startMs, endMs, label = '') {
  return { startMs, endMs, label };
}

export function validSpan(value) {
  return Boolean(value)
    && Number.isFinite(value.startMs)
    && (Number.isFinite(value.endMs) || value.endMs === Infinity)
    && value.startMs <= value.endMs;
}

export function intersects(a, b) {
  return validSpan(a) && validSpan(b) && a.startMs < b.endMs && b.startMs < a.endMs;
}

export function intersection(a, b) {
  return intersects(a, b)
    ? span(Math.max(a.startMs, b.startMs), Math.min(a.endMs, b.endMs))
    : null;
}

export function contains(outer, inner) {
  return validSpan(outer) && validSpan(inner)
    && outer.startMs <= inner.startMs && outer.endMs >= inner.endMs;
}

export function containsPoint(value, ms) {
  return validSpan(value) && value.startMs <= ms && ms < value.endMs;
}

export function merge(spans) {
  const ordered = spans.filter(validSpan)
    .map((item) => span(item.startMs, item.endMs))
    .sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const out = [];
  for (const item of ordered) {
    const last = out[out.length - 1];
    if (last && item.startMs <= last.endMs) last.endMs = Math.max(last.endMs, item.endMs);
    else out.push(item);
  }
  return out;
}

export function subtract(outer, inner) {
  if (!validSpan(outer) || !intersects(outer, inner)) return [outer].filter(validSpan);
  const out = [];
  if (outer.startMs < inner.startMs) out.push(span(outer.startMs, inner.startMs));
  if (inner.endMs < outer.endMs) out.push(span(inner.endMs, outer.endMs));
  return out;
}

// 把一个窗口切成“被支持证据覆盖 / 未覆盖”两部分。支持区间先合并；重叠
// 的证据合并后不会把未覆盖部分算成有覆盖。
export function cleave(windowSpan, supporting) {
  const covered = merge(supporting
    .map((item) => intersection(item, windowSpan))
    .filter(Boolean));
  const uncovered = [];
  let cursor = windowSpan.startMs;
  for (const item of covered) {
    if (item.startMs > cursor) uncovered.push(span(cursor, item.startMs));
    cursor = Math.max(cursor, item.endMs);
  }
  if (cursor < windowSpan.endMs) uncovered.push(span(cursor, windowSpan.endMs));
  return { covered, uncovered, complete: uncovered.length === 0 };
}

export function overlapsAny(target, spans) {
  return spans.some((item) => intersects(target, item));
}

export function lengthMs(value) {
  return validSpan(value) ? value.endMs - value.startMs : 0;
}

// 一组区间是否完整覆盖目标区间（并集意义上的覆盖）。
export function fullyCovered(spans, target) {
  if (!validSpan(target)) return false;
  const merged = merge(spans.map((item) => intersection(item, target)).filter(Boolean));
  let cursor = target.startMs;
  for (const item of merged) {
    if (item.startMs > cursor) return false;
    cursor = Math.max(cursor, item.endMs);
  }
  return cursor >= target.endMs;
}

// 两个区间列表逐段求交。
export function intersectLists(left, right) {
  const out = [];
  for (const a of left.filter(validSpan)) {
    for (const b of right.filter(validSpan)) {
      const piece = intersection(a, b);
      if (piece) out.push(piece);
    }
  }
  return merge(out);
}
