/**
 * 건물·지형 자료에 없는 비행 장애물 (송전선·철탑·굴뚝 등). 서버가 오픈스트리트맵에서 뽑아 둔 것을 받아 쓴다.
 * 높이는 대부분 자료에 없다: 경로가 그 위를 지나면 "직접 확인"으로 알린다 (넘는다고도 걸린다고도 단정하지 않는다).
 */
import { distanceM, toLocalM } from './geo';
import type { GeoPoint } from './types';

export interface ObstacleLine { k: 'power' | 'minor' | 'cable'; v?: number; p: number[] }
export interface ObstaclePoint { k: string; h?: number; x: number; y: number }
export interface Obstacles { have: boolean; lines: ObstacleLine[]; points: ObstaclePoint[] }

const LINE_NAME: Record<ObstacleLine['k'], string> = { power: '송전선', minor: '배전선', cable: '삭도(케이블)' };
const POINT_NAME: Record<string, string> = { tower: '송전탑', mast: '철탑', chimney: '굴뚝', crane: '크레인', comm: '통신탑', tower_other: '탑' };
export const lineName = (l: ObstacleLine): string => `${LINE_NAME[l.k]}${l.v ? ` ${Math.round(l.v / 1000)} kV` : ''}`;
export const pointName = (p: ObstaclePoint): string => `${POINT_NAME[p.k] ?? '탑'}${p.h ? ` ${Math.round(p.h)} m` : ''}`;

const cache = new Map<string, Promise<Obstacles>>();
/** 이 점 둘레 6 km. 같은 칸(약 2 km)은 한 번만 받는다 */
export function obstaclesAround(p: GeoPoint): Promise<Obstacles> {
  const key = `${Math.round(p.lonDeg * 50)}_${Math.round(p.latDeg * 50)}`;
  let hit = cache.get(key);
  if (!hit) {
    hit = fetch(`/twin/obstacles?lon=${(Math.round(p.lonDeg * 50) / 50).toFixed(2)}&lat=${(Math.round(p.latDeg * 50) / 50).toFixed(2)}&r=6000`)
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json() as Promise<Obstacles>; })
      .catch(() => { cache.delete(key); return { have: false, lines: [], points: [] }; });
    cache.set(key, hit);
    if (cache.size > 40) cache.delete(cache.keys().next().value as string);
  }
  return hit;
}

/** 두 선분이 만나는가 (평면 근사: 몇 km 안에서는 충분하다) */
function crosses(a: GeoPoint, b: GeoPoint, c: GeoPoint, d: GeoPoint): boolean {
  const o = a;
  const B = toLocalM(o, b), C = toLocalM(o, c), D = toLocalM(o, d);
  const side = (px: number, py: number, qx: number, qy: number, rx: number, ry: number): number => (qx - px) * (ry - py) - (qy - py) * (rx - px);
  const d1 = side(C.eastM, C.northM, D.eastM, D.northM, 0, 0);
  const d2 = side(C.eastM, C.northM, D.eastM, D.northM, B.eastM, B.northM);
  const d3 = side(0, 0, B.eastM, B.northM, C.eastM, C.northM);
  const d4 = side(0, 0, B.eastM, B.northM, D.eastM, D.northM);
  return d1 * d2 < 0 && d3 * d4 < 0;
}
/** 점에서 선분까지의 거리 (m) */
function offLegM(p: GeoPoint, a: GeoPoint, b: GeoPoint): number {
  const B = toLocalM(a, b), P = toLocalM(a, p);
  const len2 = B.eastM * B.eastM + B.northM * B.northM;
  const t = len2 > 0 ? Math.max(0, Math.min(1, (P.eastM * B.eastM + P.northM * B.northM) / len2)) : 0;
  return Math.hypot(P.eastM - B.eastM * t, P.northM - B.northM * t);
}

/** 솟은 것에 이만큼 가까이 지나면 알린다 */
export const NEAR_POINT_M = 30;

/** 경로(이어진 점들)가 지나는 선과, 가까이 스치는 솟은 것. 사람이 읽는 말로 */
export function routeHazards(path: readonly GeoPoint[], o: Obstacles): string[] {
  if (path.length < 2) return [];
  const out: string[] = [];
  const lineHits = new Map<string, number>();
  for (const l of o.lines) {
    let n = 0;
    for (let i = 0; i + 3 < l.p.length; i += 2) {
      const c = { lonDeg: l.p[i], latDeg: l.p[i + 1] }, d = { lonDeg: l.p[i + 2], latDeg: l.p[i + 3] };
      for (let k = 1; k < path.length; k += 1) if (distanceM(path[k - 1], path[k]) > 0.5 && crosses(path[k - 1], path[k], c, d)) n += 1;
    }
    if (n) lineHits.set(lineName(l), (lineHits.get(lineName(l)) ?? 0) + n);
  }
  for (const [name, n] of lineHits) out.push(`${name} 위를 ${n}번 지남 · 선 높이 자료 없음, 직접 확인`);
  const pointHits = new Map<string, number>();
  for (const p of o.points) {
    const at = { lonDeg: p.x, latDeg: p.y };
    let near = false;
    for (let k = 1; k < path.length && !near; k += 1) near = offLegM(at, path[k - 1], path[k]) < NEAR_POINT_M;
    if (near) pointHits.set(pointName(p), (pointHits.get(pointName(p)) ?? 0) + 1);
  }
  for (const [name, n] of pointHits) out.push(`${name} ${n}곳을 ${NEAR_POINT_M} m 안으로 지남${/ m$/.test(name) ? '' : ' · 높이 자료 없음'}, 직접 확인`);
  return out;
}
