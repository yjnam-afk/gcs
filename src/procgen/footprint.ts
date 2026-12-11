/** 외곽선(평면 다각형) 계산. 모두 지역 좌표 m */
import type { Vec2 } from './types';

export function signedArea(poly: readonly Vec2[]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const [x0, y0] = poly[i];
    const [x1, y1] = poly[(i + 1) % poly.length];
    a += x0 * y1 - x1 * y0;
  }
  return a / 2;
}

/** 되풀이된 점·일직선 위의 점을 빼고 반시계 방향으로 맞춘다. 쓸 수 없으면 빈 배열 */
export function cleanFootprint(points: readonly Vec2[], minEdgeM = 0.05): Vec2[] {
  const out: Vec2[] = [];
  for (const p of points) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const last = out[out.length - 1];
    if (last && Math.hypot(p[0] - last[0], p[1] - last[1]) < minEdgeM) continue;
    out.push([p[0], p[1]]);
  }
  while (out.length > 1 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < minEdgeM) out.pop();
  // 일직선 위의 점 제거
  let changed = true;
  while (changed && out.length > 3) {
    changed = false;
    for (let i = 0; i < out.length; i += 1) {
      const a = out[(i + out.length - 1) % out.length];
      const b = out[i];
      const c = out[(i + 1) % out.length];
      const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      const scale = Math.hypot(b[0] - a[0], b[1] - a[1]) * Math.hypot(c[0] - b[0], c[1] - b[1]);
      if (Math.abs(cross) < 1e-4 * Math.max(scale, 1e-9)) {
        out.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  if (out.length < 3 || Math.abs(signedArea(out)) < 1) return [];
  if (signedArea(out) < 0) out.reverse();
  return out;
}

export interface Edge {
  index: number;
  p0: Vec2;
  p1: Vec2;
  len: number;
  /** 변을 따라가는 단위 벡터 */
  dir: Vec2;
  /** 바깥쪽 단위 벡터 */
  out: Vec2;
}

/** 반시계 방향 다각형의 변 */
export function edgesOf(poly: readonly Vec2[]): Edge[] {
  return poly.map((p0, index) => {
    const p1 = poly[(index + 1) % poly.length];
    const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const dir: Vec2 = [(p1[0] - p0[0]) / len, (p1[1] - p0[1]) / len];
    return { index, p0, p1, len, dir, out: [dir[1], -dir[0]] };
  });
}

export function pointInPolygon(poly: readonly Vec2[], x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** origin 에서 dir 쪽으로 쏜 선이 외곽선과 처음 만나는 거리. 만나지 않으면 Infinity */
export function rayDistance(poly: readonly Vec2[], origin: Vec2, dir: Vec2): number {
  let best = Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const den = dir[0] * ey - dir[1] * ex;
    if (Math.abs(den) < 1e-9) continue;
    const t = ((a[0] - origin[0]) * ey - (a[1] - origin[1]) * ex) / den;
    const s = ((a[0] - origin[0]) * dir[1] - (a[1] - origin[1]) * dir[0]) / den;
    if (t > 1e-6 && s >= -1e-9 && s <= 1 + 1e-9 && t < best) best = t;
  }
  return best;
}

/** 안쪽으로 d 만큼 들인 외곽선 (모서리는 맞대어 잇는다). 꼭짓점 개수와 순서는 그대로 */
export function insetPolygon(poly: readonly Vec2[], d: number): Vec2[] {
  const edges = edgesOf(poly);
  return poly.map((p, i) => {
    const prev = edges[(i + edges.length - 1) % edges.length];
    const next = edges[i];
    // 두 변을 각각 안쪽으로 d 옮긴 직선의 교점
    const nx = -(prev.out[0] + next.out[0]);
    const ny = -(prev.out[1] + next.out[1]);
    const nl = Math.hypot(nx, ny);
    if (nl < 1e-6) return [p[0] - next.out[0] * d, p[1] - next.out[1] * d] as Vec2;
    const cos = -(nx / nl) * next.out[0] - (ny / nl) * next.out[1];
    const k = Math.min(d / Math.max(cos, 0.25), d * 4);
    return [p[0] + (nx / nl) * k, p[1] + (ny / nl) * k] as Vec2;
  });
}

/** 귀 자르기 삼각분할. 반시계 방향 다각형 → 꼭짓점 번호 3개씩 (반시계) */
export function triangulate(poly: readonly Vec2[]): number[] {
  const n = poly.length;
  const idx = poly.map((_, i) => i);
  const out: number[] = [];
  const cross = (a: Vec2, b: Vec2, c: Vec2): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  let guard = n * n + 8;
  while (idx.length > 3 && guard > 0) {
    guard -= 1;
    let cut = false;
    for (let i = 0; i < idx.length; i += 1) {
      const ia = idx[(i + idx.length - 1) % idx.length];
      const ib = idx[i];
      const ic = idx[(i + 1) % idx.length];
      const a = poly[ia];
      const b = poly[ib];
      const c = poly[ic];
      if (cross(a, b, c) <= 1e-9) continue; // 오목한 꼭짓점
      let empty = true;
      for (const k of idx) {
        if (k === ia || k === ib || k === ic) continue;
        const p = poly[k];
        if (cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0) {
          empty = false;
          break;
        }
      }
      if (!empty) continue;
      out.push(ia, ib, ic);
      idx.splice(i, 1);
      cut = true;
      break;
    }
    if (!cut) break; // 꼬인 외곽선: 남은 것은 부채꼴로 마무리
  }
  for (let i = 1; i + 1 < idx.length; i += 1) out.push(idx[0], idx[i], idx[i + 1]);
  return out;
}
