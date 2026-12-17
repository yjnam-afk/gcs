/** 값이 수만 개인 선을 화면 한 칸(픽셀)마다 가장 작은 값과 큰 값으로 줄인다. 평균을 내면 순간의 튐이 사라지므로 내지 않는다 */
export interface Column { x: number; min: number; max: number; last: number }

/** gapMs 보다 오래 빈 곳은 null 로 끊는다 (받지 못한 동안을 이어 그리면 없는 값을 지어내는 것이 된다) */
export function columns(times: number[], values: Array<number | null>, startMs: number, endMs: number, width: number, gapMs = 3000): Array<Column | null> {
  const out: Array<Column | null> = [];
  const scale = width / Math.max(1, endMs - startMs);
  let cur: Column | null = null;
  let lastMs = -Infinity;
  for (let i = 0; i < times.length; i += 1) {
    const v = values[i];
    if (v === null || !Number.isFinite(v)) continue;
    const x = Math.min(width - 1, Math.max(0, Math.floor((times[i] - startMs) * scale)));
    if (cur && times[i] - lastMs > gapMs) { out.push(null); cur = null; }
    if (cur && cur.x === x) { cur.min = Math.min(cur.min, v); cur.max = Math.max(cur.max, v); cur.last = v; } else { cur = { x, min: v, max: v, last: v }; out.push(cur); }
    lastMs = times[i];
  }
  return out;
}

/** 눈금으로 쓰기 좋은 위아래 끝 (1·2·5 배수) */
export function niceRange(min: number, max: number, floor: number): [number, number] {
  let lo = min;
  let hi = max;
  if (hi - lo < floor) { const mid = (hi + lo) / 2; lo = mid - floor / 2; hi = mid + floor / 2; if (min >= 0 && lo < 0) { lo = 0; hi = floor; } }
  const raw = (hi - lo) / 2;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((k) => k * mag).find((s) => s >= raw * 0.999) ?? raw;
  const clean = (v: number): number => Number(v.toPrecision(10));
  return [clean(Math.floor(lo / step + 1e-9) * step), clean(Math.ceil(hi / step - 1e-9) * step)];
}

/** t 바로 앞(같은 때 포함)의 자리. 없으면 -1 */
export function before(times: number[], t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] <= t) lo = mid + 1; else hi = mid; }
  return lo - 1;
}
