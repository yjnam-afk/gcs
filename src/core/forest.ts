/**
 * 숲의 나무 높이 (사내 임상도의 임분고). 지형 높이에 더해 산의 '최종 높이'를 구한다.
 * 비행 안전 점검(경로·전방 장애물)이 건물 높이와 함께 쓴다. DOM·Cesium 을 쓰지 않는다.
 */
import { obstacleHeights } from './buildings';
import type { GeoPoint } from './types';

/** 임분고는 그 숲의 평균 높이다. 그보다 큰 나무·가지 끝에 대한 여유 (m) */
export const CANOPY_EXTRA_M = 3;
/** 같은 자리(약 20 m 칸)는 다시 묻지 않는다 */
const GRID = 0.0002;
const known = new Map<string, number>();
/** 아직 묻지 않은 자리와, 묻고 있는 자리. 기체 30대가 저마다 물으면 요청 30건이 브라우저의 연결 자리(주소마다 6개)를 다 차지해 지도가 못 받는다 → 모아서 한 번에 묻는다 */
const queued = new Map<string, GeoPoint>();
const asking = new Set<string>();
let round: Promise<void> | null = null;
const BATCH = 200;
async function ask(): Promise<void> {
  await new Promise((r) => setTimeout(r, 40));
  while (queued.size) {
    const part = [...queued].slice(0, BATCH);
    for (const [k] of part) { queued.delete(k); asking.add(k); }
    try {
      const pts = part.map(([, p]) => `${p.lonDeg.toFixed(5)},${p.latDeg.toFixed(5)}`).join(';');
      const res = await fetch(`/twin/forest-height?pts=${pts}`);
      if (!res.ok) throw new Error(`응답 ${res.status}`);
      const { heights } = (await res.json()) as { heights: Array<number | null> };
      part.forEach(([k], j) => { const v = heights[j]; if (typeof v === 'number') known.set(k, v > 0 ? v + CANOPY_EXTRA_M : 0); });
    } catch (err) {
      console.warn('임상도(나무 높이)를 받지 못했습니다:', err);
    } finally {
      for (const [k] of part) asking.delete(k);
    }
  }
  if (known.size > 20_000) for (const k of [...known.keys()].slice(0, 5000)) known.delete(k);
}
const keyOf = (p: GeoPoint): string => `${Math.round(p.lonDeg / GRID)},${Math.round(p.latDeg / GRID)}`;

/** 여러 점의 나무 높이 (지면 위 m, 여유 포함). 숲이 아니면 0, 자료를 받지 못하면 null */
export async function canopyHeights(points: readonly GeoPoint[]): Promise<Array<number | null>> {
  if (!points.length || typeof window === 'undefined') return points.map(() => 0);
  let wait = false;
  for (const p of points) {
    const k = keyOf(p);
    if (known.has(k)) continue;
    wait = true;
    if (!asking.has(k)) queued.set(k, p);
  }
  if (wait) {
    round ??= ask().finally(() => { round = null; });
    await round;
  }
  return points.map((p) => known.get(keyOf(p)) ?? null);
}

/** 지면 위 장애물 높이 = 건물과 나무 중 높은 쪽. 어느 한쪽이라도 모르면 null */
export async function groundObstacles(points: readonly GeoPoint[]): Promise<Array<number | null>> {
  const [b, c] = await Promise.all([obstacleHeights(points), canopyHeights(points)]);
  return b.map((v, i) => { const t = c[i]; return v === null || t === null ? null : Math.max(v, t); });
}
