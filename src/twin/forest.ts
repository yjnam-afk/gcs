/**
 * 임상도 (사내 공간정보 서버 forest 층, 산림청 1:5,000 임상도): 숲 조각마다 임상(침엽·활엽·혼효)·수종·임분고(나무 높이 m)·밀도.
 *  - 나무 높이: 지형 높이에 더해 산의 '최종 높이'(나무 꼭대기)를 구한다 → 비행 안전 점검이 쓴다
 *  - 계절 색: 임상·수종은 자료 값이고, 달마다의 색은 규칙이다 (활엽수·낙엽송은 가을에 물들고 겨울에 잎이 진다, 상록 침엽수는 그대로).
 *    항공사진은 잎이 무성한 때의 것이므로 그 위에 반투명으로 덧입힌다. 여름에는 아무것도 덧입히지 않는다
 * 0.04° 칸 단위로 받아 디스크에 30일 둔다.
 */
import { readFile, stat } from 'node:fs/promises';
import { saveLater } from './cacheFile';
import { join } from 'node:path';
import { politeFetch } from './dem';
import { tileBounds } from './geo';
import { encodePng } from './ground';

const GATEWAY = (process.env.TWIN_GATEWAY_URL ?? 'http://10.0.120.204').replace(/\/$/, '');
const DATA_DIR = process.env.TWIN_DATA_DIR ?? 'D:/gcs-twin-data';
const DIR = join(DATA_DIR, 'cache', 'forest1');
const CELL = 0.04;
const KEEP_MS = 30 * 24 * 3600_000;
const LIMIT = 5000;

/** c 침엽수(상록) · d 활엽수/낙엽송(잎이 짐) · m 혼효림 · b 죽림 · n 나무 없음 */
export type ForestKind = 'c' | 'd' | 'm' | 'b' | 'n';
export interface Stand {
  kind: ForestKind;
  /** 임분고 (m). 자료에 없으면 0 */
  h: number;
  /** 수종 이름 (자료 값) */
  sp: string;
  /** 밀도: 소·중·밀 (없으면 '') */
  dn: string;
  /** 고리들 [경도, 위도] (첫 고리가 바깥) — 여러 조각이면 조각마다 한 묶음 */
  polys: number[][][][];
  bbox: [number, number, number, number];
}

interface Feature { properties?: Record<string, unknown> | null; geometry?: { type: string; coordinates: unknown } | null }

function kindOf(p: Record<string, unknown>): ForestKind {
  const sp = String(p.koftr_nm ?? '');
  // 낙엽송(일본잎갈나무)은 침엽수지만 잎이 진다
  if (/낙엽송|잎갈/.test(sp)) return 'd';
  switch (String(p.frtp_cd ?? '')) {
    case '1': return 'c';
    case '2': return 'd';
    case '3': return 'm';
    case '4': return 'b';
    default: return 'n';
  }
}

function slim(features: Feature[]): Stand[] {
  const out: Stand[] = [];
  for (const f of features) {
    const g = f.geometry;
    const p = f.properties ?? {};
    const raw = g?.type === 'Polygon' ? [g.coordinates as number[][][]] : g?.type === 'MultiPolygon' ? (g.coordinates as number[][][][]) : [];
    if (!raw.length) continue;
    const polys = raw.map((poly) => poly.map((ring) => ring.map(([lon, lat]) => [Number(lon.toFixed(6)), Number(lat.toFixed(6))])));
    let w = 180, s = 90, e = -180, n = -90;
    for (const poly of polys) for (const [lon, lat] of poly[0]) { w = Math.min(w, lon); e = Math.max(e, lon); s = Math.min(s, lat); n = Math.max(n, lat); }
    const h = Number(p.height);
    out.push({ kind: kindOf(p), h: h > 0 ? h : 0, sp: String(p.koftr_nm ?? ''), dn: String(p.dnst_nm ?? ''), polys, bbox: [w, s, e, n] });
  }
  return out;
}

const cells = new Map<string, Promise<Stand[]>>();

function cell(cx: number, cy: number): Promise<Stand[]> {
  const key = `${cx}_${cy}`;
  let hit = cells.get(key);
  if (!hit) {
    hit = (async () => {
      const file = join(DIR, `${key}.json`);
      const st = await stat(file).catch(() => null);
      if (st && Date.now() - st.mtimeMs < KEEP_MS) {
        try { return JSON.parse(await readFile(file, 'utf8')) as Stand[]; } catch { /* 깨진 파일은 다시 받는다 */ }
      }
      const bbox = [cx * CELL, cy * CELL, (cx + 1) * CELL, (cy + 1) * CELL].map((v) => v.toFixed(6)).join(',');
      let features: Feature[];
      try {
        const res = await politeFetch(`${GATEWAY}/collections/forest/items?bbox=${bbox}&crs=4326&out_crs=4326&limit=${LIMIT}`);
        if (res.status === 404) return [];
        if (!res.ok) throw new Error(`임상도 응답 ${res.status}`);
        features = ((await res.json()) as { features?: Feature[] }).features ?? [];
      } catch (err) {
        // 새로 받지 못하면 지난번에 받은 것을 쓴다 (나무 높이는 한 달 사이에 크게 바뀌지 않는다)
        const old = st ? await readFile(file, 'utf8').then((t) => JSON.parse(t) as Stand[]).catch(() => null) : null;
        if (old) return old;
        throw err;
      }
      if (features.length >= LIMIT) console.warn(`[임상도] 칸 ${key}: ${LIMIT}개에서 잘렸습니다 (일부 숲이 빠질 수 있음)`);
      const stands = slim(features);
      saveLater(file, JSON.stringify(stands));
      return stands;
    })();
    hit.catch(() => cells.delete(key));
    cells.set(key, hit);
    if (cells.size > 24) cells.delete(cells.keys().next().value as string);
  }
  return hit;
}

/** 이 범위의 숲 조각. 한 칸이라도 받지 못하면 던진다 (숲이 없는 것으로 보이지 않게) */
async function standsIn(west: number, south: number, east: number, north: number): Promise<Stand[]> {
  const jobs: Promise<Stand[]>[] = [];
  for (let cx = Math.floor(west / CELL); cx <= Math.floor(east / CELL); cx += 1) {
    for (let cy = Math.floor(south / CELL); cy <= Math.floor(north / CELL); cy += 1) jobs.push(cell(cx, cy));
  }
  // 칸 경계에 걸친 조각은 두 칸에 다 들어 있다: 그리거나 높이를 재는 데는 겹쳐도 결과가 같다
  return (await Promise.all(jobs)).flat().filter((s) => s.bbox[2] >= west && s.bbox[0] <= east && s.bbox[3] >= south && s.bbox[1] <= north);
}

function inRing(ring: number[][], x: number, y: number): boolean {
  let hit = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

function inStand(s: Stand, lon: number, lat: number): boolean {
  if (lon < s.bbox[0] || lon > s.bbox[2] || lat < s.bbox[1] || lat > s.bbox[3]) return false;
  for (const poly of s.polys) {
    if (!inRing(poly[0], lon, lat)) continue;
    let hole = false;
    for (let i = 1; i < poly.length && !hole; i += 1) hole = inRing(poly[i], lon, lat);
    if (!hole) return true;
  }
  return false;
}

/** 한 번의 물음에 새로 받는 칸 수의 한도 (멀리 흩어진 기체들이 물어도 점이 있는 칸만 받는다) */
const ASK_CELLS = 60;
/** 여러 점의 임분고 (m, 지면 위). 숲이 아니거나 높이 자료가 없으면 0, 그 칸을 받지 못했으면 null */
export async function forestHeights(points: Array<[number, number]>): Promise<Array<number | null>> {
  const asked = new Map<string, Promise<Stand[] | null>>();
  return Promise.all(points.map(async ([lon, lat]) => {
    const cx = Math.floor(lon / CELL), cy = Math.floor(lat / CELL);
    const key = `${cx}_${cy}`;
    let job = asked.get(key);
    if (!job) {
      if (asked.size >= ASK_CELLS) return null;
      job = cell(cx, cy).catch(() => null);
      asked.set(key, job);
    }
    const stands = await job;
    if (!stands) return null;
    let best = 0;
    for (const st of stands) if (st.h > best && inStand(st, lon, lat)) best = st.h;
    return best;
  }));
}

export interface ForestLabel { at: [number, number]; h: number; kind: ForestKind; sp: string; dn: string; areaM2: number }

/** 둘레의 숲 조각 (이름표용): 가운데 자리·높이·임상·수종. 높이 자료가 있는 것만, 넓은 것부터 */
export async function forestLabels(lon: number, lat: number, radiusM: number): Promise<{ stands: ForestLabel[] }> {
  const r = Math.min(4000, Math.max(300, radiusM || 1500));
  const dLat = r / 110_540, dLon = r / (111_320 * Math.cos((lat * Math.PI) / 180));
  const kx = 111_320 * Math.cos((lat * Math.PI) / 180), ky = 110_540;
  const out: ForestLabel[] = [];
  const seen = new Set<string>();
  for (const s of await standsIn(lon - dLon, lat - dLat, lon + dLon, lat + dLat)) {
    if (!(s.h > 0)) continue;
    // 가장 넓은 조각의 가운데 (오목한 조각은 가운데가 밖에 놓일 수 있다: 그때는 안에 드는 꼭짓점 사이 점을 쓴다)
    let bestRing: number[][] | null = null, bestArea = 0;
    for (const poly of s.polys) {
      let a = 0;
      const ring = poly[0];
      for (let i = 0; i + 1 < ring.length; i += 1) a += (ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1]);
      a = Math.abs(a / 2) * kx * ky;
      if (a > bestArea) { bestArea = a; bestRing = ring; }
    }
    if (!bestRing || bestArea < 2500) continue;
    let cxm = 0, cym = 0;
    for (const [x, y] of bestRing) { cxm += x; cym += y; }
    let at: [number, number] = [cxm / bestRing.length, cym / bestRing.length];
    if (!inRing(bestRing, at[0], at[1])) {
      const a = bestRing[0], b = bestRing[Math.floor(bestRing.length / 2)];
      at = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      if (!inRing(bestRing, at[0], at[1])) continue;
    }
    if (Math.hypot((at[0] - lon) * kx, (at[1] - lat) * ky) > r) continue;
    const key = `${at[0].toFixed(5)},${at[1].toFixed(5)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ at: [Number(at[0].toFixed(6)), Number(at[1].toFixed(6))], h: s.h, kind: s.kind, sp: s.sp, dn: s.dn, areaM2: Math.round(bestArea) });
  }
  out.sort((a, b) => b.areaM2 - a.areaM2);
  return { stands: out.slice(0, 400) };
}

type Tint = [number, number, number, number]; // r g b a(0~1)
/** 잎이 지는 숲(활엽수·낙엽송)의 달별 덧입힘 색. 여름(6~8월)은 사진 그대로 */
const DECIDUOUS: Record<number, Tint | null> = {
  1: [124, 110, 94, 0.5], 2: [124, 110, 94, 0.5], 3: [130, 116, 92, 0.44],
  4: [156, 184, 96, 0.34], 5: [128, 176, 84, 0.22],
  6: null, 7: null, 8: null,
  9: [150, 160, 70, 0.14], 10: [196, 122, 48, 0.46], 11: [156, 100, 58, 0.54],
  12: [124, 110, 94, 0.5],
};
/** 상록 침엽수: 겨울에 조금 어둡고 탁해질 뿐이다 */
const CONIFER: Record<number, Tint | null> = { 12: [52, 70, 54, 0.16], 1: [52, 70, 54, 0.16], 2: [52, 70, 54, 0.16] };

function tintOf(kind: ForestKind, month: number): Tint | null {
  if (kind === 'd') return DECIDUOUS[month] ?? null;
  if (kind === 'c') return CONIFER[month] ?? null;
  if (kind === 'm') {
    const d = DECIDUOUS[month];
    return d ? [d[0], d[1], d[2], d[3] * 0.55] : null;
  }
  return null;
}

const SIZE = 256;
const EMPTY = encodePng(new Uint8Array(4), 1, 1);

/** 계절 색 타일 (투명 바탕). 줌 12~16 만 그린다 */
export async function forestTile(z: number, x: number, y: number, month: number): Promise<Uint8Array> {
  if (z < 12 || z > 16 || !(month >= 1 && month <= 12)) return EMPTY;
  if (!DECIDUOUS[month] && !CONIFER[month]) return EMPTY;
  const b = tileBounds(z, x, y);
  const stands = await standsIn(b.west, b.south, b.east, b.north);
  if (!stands.length) return EMPTY;
  const n = 2 ** z;
  const px = (lon: number): number => (((lon + 180) / 360) * n - x) * SIZE;
  const py = (lat: number): number => {
    const s = Math.sin((lat * Math.PI) / 180);
    return ((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n - y) * SIZE;
  };
  const out = new Uint8Array(SIZE * SIZE * 4);
  let any = false;
  const xs: number[] = [];
  for (const s of stands) {
    const tint = tintOf(s.kind, month);
    if (!tint) continue;
    // 나무가 성긴 숲은 바닥이 더 보인다: 덧입힘도 옅게
    const a = Math.round(255 * tint[3] * (s.dn === '소' ? 0.6 : s.dn === '중' ? 0.85 : 1));
    for (const poly of s.polys) {
      const rings = poly.map((ring) => ring.map(([lon, lat]) => [px(lon), py(lat)] as [number, number]));
      let minY = Infinity, maxY = -Infinity;
      for (const [, yy] of rings[0]) { minY = Math.min(minY, yy); maxY = Math.max(maxY, yy); }
      const y0 = Math.max(0, Math.floor(minY)), y1 = Math.min(SIZE - 1, Math.ceil(maxY));
      for (let row = y0; row <= y1; row += 1) {
        const yc = row + 0.5;
        xs.length = 0;
        // 짝홀 채움: 구멍 고리도 같이 넣으면 구멍은 비워진다
        for (const ring of rings) {
          for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
            const [xi, yi] = ring[i], [xj, yj] = ring[j];
            if (yi > yc !== yj > yc) xs.push(((xj - xi) * (yc - yi)) / (yj - yi) + xi);
          }
        }
        xs.sort((p, q) => p - q);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const from = Math.max(0, Math.ceil(xs[k] - 0.5)), to = Math.min(SIZE - 1, Math.floor(xs[k + 1] - 0.5));
          for (let col = from; col <= to; col += 1) {
            const i = (row * SIZE + col) * 4;
            if (out[i + 3] >= a) continue; // 겹친 조각은 진한 쪽 하나만
            out[i] = tint[0]; out[i + 1] = tint[1]; out[i + 2] = tint[2]; out[i + 3] = a;
            any = true;
          }
        }
      }
    }
  }
  return any ? encodePng(out, SIZE, SIZE) : EMPTY;
}
