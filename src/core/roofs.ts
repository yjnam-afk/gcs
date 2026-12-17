/**
 * 실사 건물 모형의 윗면 높이 (옥탑 · 난간까지, 약 1 m 간격). 서버가 원본 모형에서 만들어 준 높이표를 받아 읽는다.
 * 전에는 화면을 한 점씩 따로 그려 깊이를 되읽었다: 한 점에 20~40 ms 가 들어 화면이 멈췄고, 늦으면 점검에서 빠졌다.
 */
import { roofCell, ROOF_CELL_DEG, ROOF_N, ROOF_NONE, ROOF_UNIT } from './roofGrid';
import type { GeoPoint } from './types';

const MAX_CELLS = 300;
/** 받지 못한 칸을 다시 청하기까지 */
const RETRY_MS = 20_000;
interface Cell { grid: Int16Array | null; failedAt: number; job: Promise<void> | null; late: boolean }
const cells = new Map<string, Cell>();
let revision = 0;
/** 기다리다 만 높이표가 뒤늦게 도착할 때마다 커진다: 그 값으로 다시 점검해야 한다 */
export const roofRevision = (): number => revision;

function cellOf(cx: number, cy: number): Cell {
  const key = `${cx}/${cy}`;
  let c = cells.get(key);
  if (c) { cells.delete(key); cells.set(key, c); } else {
    c = { grid: null, failedAt: Number.NEGATIVE_INFINITY, job: null, late: false };
    cells.set(key, c);
    if (cells.size > MAX_CELLS) cells.delete(cells.keys().next().value as string);
  }
  if (!c.grid && !c.job && Date.now() - c.failedAt > RETRY_MS) {
    const mine = c;
    mine.job = fetch(`/twin/roofs/${key}.bin`, { signal: AbortSignal.timeout(60_000) })
      .then(async (r) => { if (!r.ok) throw new Error(String(r.status)); return new Int16Array(await r.arrayBuffer()); })
      .then((grid) => {
        if (grid.length !== ROOF_N * ROOF_N) throw new Error('크기가 다름');
        mine.grid = grid;
        if (mine.late) { mine.late = false; revision += 1; }
      })
      .catch(() => { mine.failedAt = Date.now(); })
      .finally(() => { mine.job = null; });
  }
  return c;
}

/** 눈 하나의 높이. 모서리에 걸친 건물을 놓치지 않게 둘레 8칸까지 본다 (약 1 m 여유) */
export function readRoof(grid: Int16Array, cx: number, cy: number, p: GeoPoint): number | null {
  const x = Math.min(ROOF_N - 1, Math.floor((p.lonDeg / ROOF_CELL_DEG - cx) * ROOF_N));
  const y = Math.min(ROOF_N - 1, Math.floor((p.latDeg / ROOF_CELL_DEG - cy) * ROOF_N));
  let top = ROOF_NONE;
  for (let j = Math.max(0, y - 1); j <= Math.min(ROOF_N - 1, y + 1); j += 1) {
    for (let i = Math.max(0, x - 1); i <= Math.min(ROOF_N - 1, x + 1); i += 1) top = Math.max(top, grid[j * ROOF_N + i]);
  }
  return top === ROOF_NONE ? null : top / ROOF_UNIT;
}

/** 지점마다 건물 윗면의 타원체 높이. 건물이 없거나 아직 모르면 null. waitMs 까지만 기다린다 */
export async function roofHeights(points: readonly GeoPoint[], waitMs: number): Promise<Array<number | null>> {
  const need = new Map<string, { c: Cell; cx: number; cy: number }>();
  const which = points.map((p) => {
    const [cx, cy] = roofCell(p.lonDeg, p.latDeg);
    const key = `${cx}/${cy}`;
    let n = need.get(key);
    if (!n) need.set(key, (n = { c: cellOf(cx, cy), cx, cy }));
    return n;
  });
  const jobs = [...need.values()].map((n) => n.c.job).filter((j): j is Promise<void> => !!j);
  if (jobs.length && waitMs > 0) await Promise.race([Promise.all(jobs), new Promise<void>((r) => setTimeout(r, waitMs))]);
  if (waitMs > 0) for (const { c } of need.values()) if (c.job) c.late = true;
  return points.map((p, i) => { const { c, cx, cy } = which[i]; return c.grid ? readRoof(c.grid, cx, cy, p) : null; });
}

/** 높이표를 받지 못한 자리가 있는가 (건물이 없는 것과 모르는 것은 다르다) */
export const roofsUnknown = (points: readonly GeoPoint[]): boolean =>
  points.some((p) => { const [cx, cy] = roofCell(p.lonDeg, p.latDeg); return !cells.get(`${cx}/${cy}`)?.grid; });
