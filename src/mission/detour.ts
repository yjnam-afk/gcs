/**
 * 높이 상한보다 높은 건물·산은 넘을 수 없다 → 옆으로 돌아가는 길을 찾는다.
 * 전에는 "높이 상한 초과"라고만 하고 멈춰, 운용자가 구역을 줄여 가며 되풀이해야 했다.
 * 넘을 수 있는 곳은 원래 길을 그대로 두고, 막힌 구간만 바꾼다. 길이 없으면 원래 길을 돌려준다 (뒤의 점검이 막는다)
 */
import { distanceM } from '../core/geo';
import type { GeoPoint } from '../core/types';
import type { TerrainSampler } from './plan';

export interface DetourLimits {
  /** 땅·건물 윗면이 이 해발 높이를 넘으면 지나갈 수 없다 */
  topMslM: number;
  /** 막힌 곳에서 옆으로 두는 거리 */
  marginM: number;
  /** 들어가면 안 되는 곳 (지오펜스 밖, 금지 구역) */
  closed?: (p: GeoPoint) => boolean;
}

const STEP_M = 10;
const MAX_CELLS = 7000;
const M_LAT = 110_540;

/** route 의 첫 점과 끝 점은 바꾸지 않는다. dropped = 넘을 수 없는 건물 위라 빼고 지나간 점의 수 */
export async function detour(route: readonly GeoPoint[], sample: TerrainSampler, limits: DetourLimits): Promise<{ route: GeoPoint[]; dropped: number; changed: boolean }> {
  const legs: GeoPoint[][] = [];
  for (let i = 1; i < route.length; i += 1) legs.push(between(route[i - 1], route[i]));
  const flat = legs.flat();
  const ground = await sample(flat);
  const shut = (p: GeoPoint, g: number | null): boolean => g === null || g > limits.topMslM || !!limits.closed?.(p);
  const legShut: boolean[] = [];
  const pointShut: boolean[] = route.map(() => false);
  let k = 0;
  legs.forEach((leg, i) => {
    let bad = false;
    leg.forEach((p, j) => {
      const s = shut(p, ground[k]);
      k += 1;
      if (i === 0 && j === 0) return; // 기체가 서 있는 자리
      if (i === legs.length - 1 && j === leg.length - 1) return;
      if (s) bad = true;
      if (j === leg.length - 1) pointShut[i + 1] = s;
    });
    legShut.push(bad);
  });
  // 운용자가 금지 구역이나 펜스 밖을 찍었으면 말없이 빼지 않는다: 그대로 두어 점검에서 알린다
  if (limits.closed && route.slice(1, -1).some((p) => limits.closed!(p))) return { route: [...route], dropped: 0, changed: false };
  if (!legShut.some(Boolean)) return { route: [...route], dropped: 0, changed: false };

  const out: GeoPoint[] = [route[0]];
  let dropped = 0;
  let from = 0;
  for (let i = 1; i < route.length; i += 1) {
    if (pointShut[i] && i < route.length - 1) { dropped += 1; continue; }
    if (legShut.slice(from, i).some(Boolean)) {
      const way = (await search(route[from], route[i], sample, shut, limits.marginM, 250)) ?? (await search(route[from], route[i], sample, shut, limits.marginM, 800));
      if (!way) return { route: [...route], dropped: 0, changed: false };
      out.push(...way);
    }
    out.push(route[i]);
    from = i;
  }
  return { route: out, dropped, changed: true };
}

function between(a: GeoPoint, b: GeoPoint): GeoPoint[] {
  const n = Math.max(1, Math.ceil(distanceM(a, b) / STEP_M));
  return Array.from({ length: n + 1 }, (_, i) => ({ latDeg: a.latDeg + ((b.latDeg - a.latDeg) * i) / n, lonDeg: a.lonDeg + ((b.lonDeg - a.lonDeg) * i) / n }));
}

/** 칸으로 나눈 땅에서 가장 짧은 길 (A*). 꺾이는 점만 돌려준다 (양 끝은 뺀다) */
async function search(a: GeoPoint, b: GeoPoint, sample: TerrainSampler, shut: (p: GeoPoint, g: number | null) => boolean, marginM: number, padM: number): Promise<GeoPoint[] | null> {
  const mLon = 111_320 * Math.cos((a.latDeg * Math.PI) / 180);
  const bx = (b.lonDeg - a.lonDeg) * mLon, by = (b.latDeg - a.latDeg) * M_LAT;
  const x0 = Math.min(0, bx) - padM, y0 = Math.min(0, by) - padM;
  const wM = Math.abs(bx) + padM * 2, hM = Math.abs(by) + padM * 2;
  const cell = Math.max(STEP_M, Math.sqrt((wM * hM) / MAX_CELLS));
  const W = Math.ceil(wM / cell) + 1, H = Math.ceil(hM / cell) + 1;
  const at = (i: number): GeoPoint => ({ lonDeg: a.lonDeg + (x0 + (i % W) * cell) / mLon, latDeg: a.latDeg + (y0 + Math.floor(i / W) * cell) / M_LAT });
  const points = Array.from({ length: W * H }, (_, i) => at(i));
  const ground = await sample(points);
  const raw = new Uint8Array(W * H);
  points.forEach((p, i) => { raw[i] = shut(p, ground[i]) ? 1 : 0; });
  // 막힌 곳 둘레로 여유를 둔다
  const r = Math.ceil(marginM / cell);
  const wall = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
    if (!raw[y * W + x]) continue;
    for (let dy = -r; dy <= r; dy += 1) for (let dx = -r; dx <= r; dx += 1) {
      const nx = x + dx, ny = y + dy;
      if (nx >= 0 && ny >= 0 && nx < W && ny < H && Math.hypot(dx, dy) * cell <= marginM + cell * 0.5) wall[ny * W + nx] = 1;
    }
  }
  const idx = (x: number, y: number): number => Math.round((y - y0) / cell) * W + Math.round((x - x0) / cell);
  const start = idx(0, 0), goal = idx(bx, by);
  // 양 끝 바로 둘레에서는 실제로 막힌 칸만 막힌 것으로 본다 (건물 옆에서 뜨고 내릴 수 있게)
  for (const c of [start, goal]) for (let dy = -r; dy <= r; dy += 1) for (let dx = -r; dx <= r; dx += 1) {
    const nx = (c % W) + dx, ny = Math.floor(c / W) + dy;
    if (nx >= 0 && ny >= 0 && nx < W && ny < H) wall[ny * W + nx] = raw[ny * W + nx];
  }
  wall[start] = 0;
  wall[goal] = 0;
  const cost = new Float64Array(W * H).fill(Infinity);
  const came = new Int32Array(W * H).fill(-1);
  const done = new Uint8Array(W * H);
  const left = (i: number): number => Math.hypot((i % W) - (goal % W), Math.floor(i / W) - Math.floor(goal / W));
  const heap: Array<[number, number]> = [];
  const push = (f: number, i: number): void => {
    heap.push([f, i]);
    let c = heap.length - 1;
    while (c > 0) { const p = (c - 1) >> 1; if (heap[p][0] <= heap[c][0]) break; [heap[p], heap[c]] = [heap[c], heap[p]]; c = p; }
  };
  const pop = (): number => {
    const top = heap[0][1];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      for (let c = 0; ;) {
        const l = c * 2 + 1;
        if (l >= heap.length) break;
        const m = l + 1 < heap.length && heap[l + 1][0] < heap[l][0] ? l + 1 : l;
        if (heap[c][0] <= heap[m][0]) break;
        [heap[c], heap[m]] = [heap[m], heap[c]];
        c = m;
      }
    }
    return top;
  };
  cost[start] = 0;
  push(left(start), start);
  while (heap.length) {
    const i = pop();
    if (i === goal) break;
    if (done[i]) continue;
    done[i] = 1;
    const x = i % W, y = Math.floor(i / W);
    for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
      const nx = x + dx, ny = y + dy;
      if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const n = ny * W + nx;
      if (wall[n] || done[n] || (dx && dy && (wall[y * W + nx] || wall[ny * W + x]))) continue;
      const c = cost[i] + Math.hypot(dx, dy);
      if (c < cost[n]) { cost[n] = c; came[n] = i; push(c + left(n), n); }
    }
  }
  if (came[goal] < 0 && goal !== start) return null;
  const cells: number[] = [];
  for (let i = goal; i >= 0; i = came[i]) cells.push(i);
  cells.reverse();
  // 곧게 갈 수 있는 데까지는 중간 점을 뺀다
  const clear = (p: number, q: number): boolean => {
    const px = p % W, py = Math.floor(p / W), dx = (q % W) - px, dy = Math.floor(q / W) - py;
    const n = Math.ceil(Math.hypot(dx, dy) * 2);
    for (let k = 1; k < n; k += 1) if (wall[Math.round(py + (dy * k) / n) * W + Math.round(px + (dx * k) / n)]) return false;
    return true;
  };
  const way: GeoPoint[] = [];
  for (let i = 0; i < cells.length - 1;) {
    let j = cells.length - 1;
    while (j > i + 1 && !clear(cells[i], cells[j])) j -= 1;
    if (j < cells.length - 1) way.push(at(cells[j]));
    i = j;
  }
  return way;
}
