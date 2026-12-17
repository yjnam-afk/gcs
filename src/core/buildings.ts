/**
 * 실제 건물 자료 (사내 공간정보 서버의 building_3d: 외곽선 + 높이 h + 지상 층수 bflr_co).
 * 디지털 트윈 화면(3D 건물 세우기)과 비행 안전 점검(경로·전방 장애물)이 같은 자료를 함께 쓴다.
 * DOM·Cesium 을 쓰지 않는다.
 */
import type { GeoPoint } from './types';

export type Vec2 = [number, number];
export type BuildingUse = 'apartment' | 'villa' | 'commercial' | 'industrial' | 'other';

export interface Footprint {
  id: string;
  /** 외곽선 중심 (지역 좌표 원점) */
  lonDeg: number;
  latDeg: number;
  /** 외곽선 (중심 기준 동·북 m) */
  ring: Vec2[];
  areaM2: number;
  /** 원자료 높이 (m). 없으면 null */
  heightM: number | null;
  floors: number | null;
  use: BuildingUse;
}

/** 서버 응답에서 쓰는 부분만 (GeoJSON) */
export interface GeoFeature {
  geometry: { type: string; coordinates?: unknown } | null;
  properties: Record<string, unknown> | null;
}

/** 자료를 나눠 받는 칸 크기 (도). 위도 37° 에서 약 440 m × 400 m */
export const CELL_DEG = 0.0045;
const PER_CELL_LIMIT = 1500;
/** 기억해 두는 칸 수 (전국을 돌아다녀도 메모리가 끝없이 늘지 않게) */
const CACHE_CELLS = 1200;
const MIN_AREA_M2 = 12;
/** 비행 점검에서 외곽선 바깥으로 더 띄우는 거리 (m): 외곽선 오차·기체 크기·바람 */
export const BUILDING_BUFFER_M = 4;
/** 옥탑·안테나 등 원자료 높이에 없는 것 (m) */
export const ROOF_EXTRA_M = 3;

const M_PER_DEG_LAT = 110_540;
const mPerDegLon = (latDeg: number): number => 111_320 * Math.cos((latDeg * Math.PI) / 180);

export const buildingsUrl = ((import.meta.env?.VITE_TWIN_BUILDINGS_URL as string | undefined) ?? '').trim();

function polygonArea(ring: readonly Vec2[]): number {
  let a = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

/** 높이 결측 처리: 높이 → 층수×3 m → 6 m (procgen 의 resolveHeight 와 같은 규칙) */
export function buildingHeightM(fp: Pick<Footprint, 'heightM' | 'floors'>): number {
  if (fp.heightM && fp.heightM > 0) return fp.heightM;
  if (fp.floors && fp.floors > 0) return Math.round(fp.floors) * 3;
  return 6;
}

/** 용도 코드 대응표가 없어 높이·층수·면적으로 형태를 가늠한다 */
export function guessUse(heightM: number | null, floors: number | null, areaM2: number): BuildingUse {
  const f = floors ?? (heightM ? heightM / 3 : 0);
  if (f >= 10 && areaM2 >= 250) return 'apartment';
  if (f >= 3 && areaM2 < 400) return 'villa';
  if (areaM2 >= 1500 && f <= 3) return 'industrial';
  return f >= 3 ? 'commercial' : 'other';
}

export function toFootprint(feature: GeoFeature, index: number): Footprint | null {
  const g = feature.geometry;
  let outer: number[][] | undefined;
  if (g?.type === 'Polygon') outer = (g.coordinates as number[][][])[0];
  else if (g?.type === 'MultiPolygon') {
    // 여러 조각이면 꼭짓점이 가장 많은 조각 하나만 쓴다
    outer = (g.coordinates as number[][][][]).map((p) => p[0]).sort((a, b) => b.length - a.length)[0];
  }
  if (!outer || outer.length < 4) return null;
  const pts = outer.slice(0, -1);
  const lonDeg = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const latDeg = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  const kx = mPerDegLon(latDeg);
  const ring: Vec2[] = pts.map((p) => [(p[0] - lonDeg) * kx, (p[1] - latDeg) * M_PER_DEG_LAT]);
  const areaM2 = polygonArea(ring);
  if (areaM2 < MIN_AREA_M2) return null;
  const props = feature.properties ?? {};
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  const heightM = num(props.h);
  const floors = num(props.bflr_co);
  const id = String(props.nf_id ?? props.molit_ufid ?? `${lonDeg.toFixed(6)},${latDeg.toFixed(6)},${index}`);
  return { id, lonDeg, latDeg, ring, areaM2, heightM, floors, use: guessUse(heightM, floors, areaM2) };
}

const cellOf = (lonDeg: number, latDeg: number): [number, number] => [Math.floor(lonDeg / CELL_DEG), Math.floor(latDeg / CELL_DEG)];
const cache = new Map<string, Promise<Footprint[]>>();

/** 한 칸의 건물. 칸 경계에 걸친 건물은 중심이 있는 칸이 맡는다. 받지 못하면 던진다: "건물 없음"과 "모름"을 섞지 않는다 (다음에 다시 받는다) */
export function fetchCell(cx: number, cy: number, base = buildingsUrl): Promise<Footprint[]> {
  if (!base) return Promise.resolve([]);
  const key = `${cx},${cy}`;
  let hit = cache.get(key);
  if (!hit) {
    const bbox = [cx * CELL_DEG, cy * CELL_DEG, (cx + 1) * CELL_DEG, (cy + 1) * CELL_DEG].map((v) => v.toFixed(6)).join(',');
    const url = `${base}${base.includes('?') ? '&' : '?'}bbox=${bbox}&crs=4326&out_crs=4326&limit=${PER_CELL_LIMIT}`;
    hit = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`건물 자료 응답 ${res.status}`);
        return res.json() as Promise<{ features: GeoFeature[] }>;
      })
      .then((fc) => {
        if (!Array.isArray(fc.features)) throw new Error('건물 자료 형식이 다름');
        if (fc.features.length >= PER_CELL_LIMIT) console.warn(`건물 자료가 한 칸(${key})에서 ${PER_CELL_LIMIT}동으로 잘렸습니다 (일부 건물이 빠질 수 있음)`);
        return fc.features
          .map(toFootprint)
          .filter((f): f is Footprint => {
            if (!f) return false;
            const [x, y] = cellOf(f.lonDeg, f.latDeg);
            return x === cx && y === cy;
          });
      });
    hit.catch(() => cache.delete(key));
    cache.set(key, hit);
    if (cache.size > CACHE_CELLS) cache.delete(cache.keys().next().value as string);
  }
  return hit;
}

function inside(poly: readonly Vec2[], x: number, y: number): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

function distanceToRing(poly: readonly Vec2[], x: number, y: number): number {
  let best = Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const [ax, ay] = poly[i];
    const [bx, by] = poly[(i + 1) % poly.length];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2)) : 0;
    best = Math.min(best, Math.hypot(x - (ax + t * dx), y - (ay + t * dy)));
  }
  return best;
}

/** 칸마다, 건물을 작은 네모(약 45 m)로 나눠 적어 둔 찾아보기: 점 하나에 둘레의 건물 수천 동을 훑지 않게 한다 */
const BUCKET_DEG = 0.0005;
const bucketOf = (lonDeg: number, latDeg: number): number => Math.floor(lonDeg / BUCKET_DEG) * 1_000_000 + Math.floor(latDeg / BUCKET_DEG);
const indexes = new WeakMap<readonly Footprint[], Map<number, Footprint[]>>();
function indexOf(cell: readonly Footprint[]): Map<number, Footprint[]> {
  let index = indexes.get(cell);
  if (index) return index;
  index = new Map();
  for (const fp of cell) {
    const kx = mPerDegLon(fp.latDeg);
    const xs = fp.ring.map((p) => p[0]);
    const ys = fp.ring.map((p) => p[1]);
    const lo = [fp.lonDeg + (Math.min(...xs) - BUILDING_BUFFER_M) / kx, fp.latDeg + (Math.min(...ys) - BUILDING_BUFFER_M) / M_PER_DEG_LAT];
    const hi = [fp.lonDeg + (Math.max(...xs) + BUILDING_BUFFER_M) / kx, fp.latDeg + (Math.max(...ys) + BUILDING_BUFFER_M) / M_PER_DEG_LAT];
    for (let i = Math.floor(lo[0] / BUCKET_DEG); i <= Math.floor(hi[0] / BUCKET_DEG); i += 1) {
      for (let j = Math.floor(lo[1] / BUCKET_DEG); j <= Math.floor(hi[1] / BUCKET_DEG); j += 1) {
        const key = i * 1_000_000 + j;
        const list = index.get(key);
        if (list) list.push(fp);
        else index.set(key, [fp]);
      }
    }
  }
  indexes.set(cell, index);
  return index;
}

/** 이 점이 건물(외곽선 + 여유 bufferM) 위에 있으면 그 건물의 높이 + 옥탑 여유, 아니면 0 */
export function obstacleHeightAt(list: readonly Footprint[], p: GeoPoint, bufferM = BUILDING_BUFFER_M): number {
  let best = 0;
  for (const fp of list) {
    const kx = mPerDegLon(fp.latDeg);
    const x = (p.lonDeg - fp.lonDeg) * kx;
    const y = (p.latDeg - fp.latDeg) * M_PER_DEG_LAT;
    if (inside(fp.ring, x, y) || distanceToRing(fp.ring, x, y) <= bufferM) {
      best = Math.max(best, buildingHeightM(fp) + ROOF_EXTRA_M);
    }
  }
  return best;
}

/**
 * 여러 점의 건물 장애물 높이 (지면 위 m). 그 둘레의 자료를 받지 못한 점은 null (모름). 건물 자료를 쓰지 않게 설정했으면 모두 0.
 * 점들이 걸친 칸(과 이웃 칸: 경계 건물·여유 거리)을 받아 둔다.
 */
export async function obstacleHeights(points: readonly GeoPoint[], base = buildingsUrl): Promise<Array<number | null>> {
  if (!base || !points.length) return points.map(() => 0);
  const keys = new Set<string>();
  for (const p of points) {
    const [cx, cy] = cellOf(p.lonDeg, p.latDeg);
    for (let dx = -1; dx <= 1; dx += 1) for (let dy = -1; dy <= 1; dy += 1) keys.add(`${cx + dx},${cy + dy}`);
  }
  // 아주 긴 경로는 칸이 너무 많아진다: 그때는 점이 있는 칸만
  const list = keys.size > 120 ? [...new Set(points.map((p) => cellOf(p.lonDeg, p.latDeg).join(',')))] : [...keys];
  const cells = await Promise.all(list.map((k) => {
    const [cx, cy] = k.split(',').map(Number);
    return fetchCell(cx, cy, base).catch((err: unknown) => {
      console.warn('건물 자료를 받지 못했습니다:', err);
      return null;
    });
  }));
  const byCell = new Map<string, Footprint[] | null>();
  list.forEach((k, i) => byCell.set(k, cells[i]));
  return points.map((p) => {
    const [cx, cy] = cellOf(p.lonDeg, p.latDeg);
    const bucket = bucketOf(p.lonDeg, p.latDeg);
    let top = 0;
    for (let dx = -1; dx <= 1; dx += 1) for (let dy = -1; dy <= 1; dy += 1) {
      const cell = byCell.get(`${cx + dx},${cy + dy}`);
      if (cell === null) return null;
      const near = cell && indexOf(cell).get(bucket);
      if (near) top = Math.max(top, obstacleHeightAt(near, p));
    }
    return top;
  });
}
