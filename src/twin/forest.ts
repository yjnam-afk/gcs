/**
 * 임상도 (사내 공간정보 서버 forest 층, 산림청 1:5,000 임상도): 숲 조각마다 임상(침엽·활엽·혼효)·수종·임분고(나무 높이 m)·밀도.
 *  - 나무 높이: 지형 높이에 더해 산의 '최종 높이'(나무 꼭대기)를 구한다 → 비행 안전 점검이 쓴다
 *  - 계절 색: 임상·수종은 자료 값이고, 달마다의 색은 수종 무리마다 적어 둔 규칙이다 (참나무는 갈색 잎이 남고, 낙엽송은 황금빛으로 물든 뒤 앙상해지고, 소나무·잣나무는 푸르다).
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
    if (cells.size > 4) cells.delete(cells.keys().next().value as string);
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
type Year = Partial<Record<number, Tint>>;
/**
 * 수종 무리마다의 달별 덧입힘 색. 수종은 임상도의 값(koftr_nm)이고, 색은 그 나무의 한 해살이를 적은 규칙이다.
 * 적지 않은 달은 사진 그대로다 (항공사진은 잎이 무성한 때의 것).
 * bare: 겨울에 잎이 다 져 앙상한 나무 (가지 사이로 바닥이 비쳐 보인다 → 얼룩지게 그린다)
 */
interface Habit { bare: boolean; year: Year }
const winter = (t: Tint, march?: Tint): Year => ({ 12: t, 1: t, 2: t, 3: march ?? [t[0], t[1], t[2], t[3] * 0.88] });
const LEAF_OUT: Year = { 4: [158, 188, 100, 0.34], 5: [128, 178, 86, 0.22], 9: [154, 162, 72, 0.14] };
const HABITS: Record<string, Habit> = {
  // 참나무류: 가을에 갈색으로 물들고, 마른 잎이 겨울에도 가지에 남아 산이 붉은 갈색을 띤다
  oak: { bare: true, year: { ...LEAF_OUT, ...winter([132, 98, 66, 0.58]), 4: [150, 176, 92, 0.32], 10: [176, 108, 46, 0.48], 11: [150, 96, 56, 0.56] } },
  // 그 밖의 활엽수: 잎이 다 져 잿빛 갈색
  broad: { bare: true, year: { ...LEAF_OUT, ...winter([124, 114, 102, 0.58]), 10: [200, 128, 52, 0.46], 11: [148, 110, 78, 0.54] } },
  // 낙엽송: 봄에 연두, 가을에 황금빛, 겨울에는 잎이 져 밝은 황갈색
  larch: { bare: true, year: { ...winter([156, 132, 96, 0.6]), 4: [150, 200, 110, 0.4], 5: [120, 186, 96, 0.24], 10: [214, 170, 60, 0.5], 11: [196, 146, 62, 0.58] } },
  // 아까시나무: 잎이 늦게 나고(5월 흰 꽃) 일찍 진다
  acacia: { bare: true, year: { ...winter([102, 96, 92, 0.58]), 4: [112, 106, 92, 0.42], 5: [214, 220, 190, 0.28], 9: [170, 170, 80, 0.18], 10: [196, 176, 70, 0.42], 11: [108, 100, 92, 0.54] } },
  // 자작나무: 흰 줄기라 겨울 숲이 밝다
  birch: { bare: true, year: { ...LEAF_OUT, ...winter([178, 172, 162, 0.52]), 10: [220, 190, 70, 0.48], 11: [178, 168, 152, 0.5] } },
  // 포플러·백합나무: 가을에 노랗다
  poplar: { bare: true, year: { ...LEAF_OUT, ...winter([136, 130, 118, 0.56]), 10: [216, 186, 66, 0.46], 11: [142, 128, 106, 0.52] } },
  // 밤나무: 6월에 누런 꽃이 숲을 덮는다
  chestnut: { bare: true, year: { ...LEAF_OUT, ...winter([126, 106, 86, 0.56]), 6: [204, 204, 144, 0.22], 10: [186, 140, 56, 0.44], 11: [140, 104, 70, 0.54] } },
  // 벚나무: 4월 꽃, 가을 붉은 단풍
  cherry: { bare: true, year: { ...LEAF_OUT, ...winter([120, 104, 100, 0.56]), 4: [236, 206, 214, 0.46], 10: [196, 92, 52, 0.46], 11: [150, 96, 70, 0.52] } },
  // 고로쇠(단풍나무류)·느티나무: 붉게 물든다
  maple: { bare: true, year: { ...LEAF_OUT, ...winter([122, 108, 100, 0.58]), 10: [204, 86, 44, 0.5], 11: [164, 84, 52, 0.54] } },
  // 은행나무: 늦가을까지 샛노랗다 (임상도에는 침엽수림으로 적혀 있지만 잎이 진다)
  ginkgo: { bare: true, year: { ...LEAF_OUT, ...winter([126, 116, 104, 0.56]), 10: [226, 196, 52, 0.5], 11: [222, 190, 60, 0.5] } },
  // 늘푸른 활엽수 (후박·가시·황칠): 겨울에도 짙은 녹색
  evergreenBroad: { bare: false, year: { 12: [40, 72, 48, 0.14], 1: [40, 72, 48, 0.14], 2: [40, 72, 48, 0.14] } },
  // 소나무: 겨울에 누런 기가 도는 녹색
  pine: { bare: false, year: { 12: [74, 88, 50, 0.2], 1: [74, 88, 50, 0.2], 2: [74, 88, 50, 0.2] } },
  // 곰솔: 검푸르다
  blackPine: { bare: false, year: { 12: [36, 58, 48, 0.24], 1: [36, 58, 48, 0.24], 2: [36, 58, 48, 0.24] } },
  // 잣나무: 푸른 기가 도는 짙은 녹색
  koreanPine: { bare: false, year: { 12: [30, 64, 66, 0.26], 1: [30, 64, 66, 0.26], 2: [30, 64, 66, 0.26] } },
  // 리기다소나무: 탁한 올리브색
  pitchPine: { bare: false, year: { 12: [86, 86, 54, 0.24], 1: [86, 86, 54, 0.24], 2: [86, 86, 54, 0.24] } },
  // 전나무·그 밖의 침엽수: 어두운 녹색
  fir: { bare: false, year: { 12: [34, 60, 48, 0.24], 1: [34, 60, 48, 0.24], 2: [34, 60, 48, 0.24] } },
  // 편백: 겨울에 누런 녹색
  cypress: { bare: false, year: { 12: [92, 92, 50, 0.26], 1: [92, 92, 50, 0.26], 2: [92, 92, 50, 0.26] } },
  // 삼나무: 겨울에 잎이 적갈색으로 변한다
  cedar: { bare: false, year: { 12: [116, 84, 52, 0.32], 1: [116, 84, 52, 0.32], 2: [116, 84, 52, 0.32] } },
  // 대나무: 겨울에도 밝은 연두
  bamboo: { bare: false, year: { 12: [140, 162, 80, 0.2], 1: [140, 162, 80, 0.2], 2: [140, 162, 80, 0.2] } },
  // 관목덤불·나무가 서지 않은 땅(미립목지): 겨울에 마른 풀빛
  shrub: { bare: true, year: { 12: [140, 124, 96, 0.4], 1: [140, 124, 96, 0.4], 2: [140, 124, 96, 0.4], 3: [140, 126, 96, 0.32], 11: [150, 128, 90, 0.34] } },
  grass: { bare: false, year: { 12: [154, 140, 104, 0.36], 1: [154, 140, 104, 0.36], 2: [154, 140, 104, 0.36], 3: [152, 142, 104, 0.28], 11: [158, 142, 100, 0.3] } },
};
const BY_NAME: Array<[RegExp, string]> = [
  [/낙엽송|잎갈/, 'larch'], [/참나무|신갈|상수리|굴참|갈참|졸참|떡갈/, 'oak'], [/아까시|아카시/, 'acacia'], [/자작|박달/, 'birch'],
  [/포플러|백합나무|사시/, 'poplar'], [/밤나무/, 'chestnut'], [/벚/, 'cherry'], [/고로쇠|단풍|느티/, 'maple'], [/은행/, 'ginkgo'],
  [/상록활엽|후박|가시나무|황칠|동백/, 'evergreenBroad'], [/리기다/, 'pitchPine'], [/곰솔|해송/, 'blackPine'], [/잣나무/, 'koreanPine'],
  [/소나무/, 'pine'], [/편백|화백/, 'cypress'], [/삼나무/, 'cedar'], [/전나무|분비|비자|가문비|침엽수/, 'fir'], [/죽림|대나무/, 'bamboo'],
  [/관목|덤불/, 'shrub'], [/미립목/, 'grass'],
];
const habitCache = new Map<string, string | null>();
/** 이 숲 조각의 수종 무리. 수종 이름으로 먼저, 이름으로 모르면 임상(침엽·활엽)으로 */
export function habitOf(kind: ForestKind, sp: string): string | null {
  const key = `${kind}|${sp}`;
  let hit = habitCache.get(key);
  if (hit === undefined) {
    hit = BY_NAME.find(([re]) => re.test(sp))?.[1] ?? (kind === 'c' ? 'fir' : kind === 'd' ? 'broad' : kind === 'b' ? 'bamboo' : kind === 'm' ? 'mixed' : null);
    habitCache.set(key, hit);
  }
  return hit;
}
/** 섞어 그리는 칸의 고르기 (지도 전체에서 이어지게 전체 화소 자리로 정한다) */
function hash(x: number, y: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** 부드럽게 이어지는 얼룩 (0~1). cell: 얼룩 하나의 크기 (줌 15 화소) */
function cloud(x: number, y: number, cell: number): number {
  const fx = x / cell, fy = y / cell;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
  const a = hash(x0, y0), b = hash(x0 + 1, y0), c = hash(x0, y0 + 1), d = hash(x0 + 1, y0 + 1);
  return a + (b - a) * sx + (c - a + (a - b + d - c) * sx) * sy;
}

const SIZE = 256;
const EMPTY = encodePng(new Uint8Array(4), 1, 1);
const TILE_DIR = join(DATA_DIR, 'cache', 'forestTile2');
const drawn = new Map<string, Uint8Array>();
const drawing = new Map<string, Promise<Uint8Array>>();

/**
 * 계절 색 타일 (투명 바탕). 줌 12~16 만 그린다.
 * 한 번 그린 장은 디스크에 둔다: 바닥 한 장(줌 18)을 합칠 때마다 숲 조각 수천 개를 다시 칠하지 않게.
 * 자료를 받지 못하면 던진다 (빈 장을 주면 '숲 없음'으로 남는다)
 */
export function forestTile(z: number, x: number, y: number, month: number): Promise<Uint8Array> {
  if (z < 12 || z > 16 || !(month >= 1 && month <= 12)) return Promise.resolve(EMPTY);
  const key = `${month}_${z}_${x}_${y}`;
  const mem = drawn.get(key);
  if (mem) return Promise.resolve(mem);
  let job = drawing.get(key);
  if (!job) {
    job = (async () => {
      const file = join(TILE_DIR, `${key}.png`);
      let png: Uint8Array | null = await readFile(file).catch(() => null);
      if (!png?.length) {
        png = await drawForest(z, x, y, month);
        saveLater(file, png);
      }
      drawn.set(key, png);
      if (drawn.size > 600) drawn.delete(drawn.keys().next().value as string);
      return png;
    })().finally(() => drawing.delete(key));
    drawing.set(key, job);
  }
  return job;
}
/**
 * 이미 그려 둔 장만 바로 준다. 없으면 null (지도가 임상도를 받느라 서 있지 않게).
 * 여기서 그리지도 않는다: 넓은 장(줌 12·13)은 임상도 칸 4~9개(칸마다 10 MB)를 풀어 칠해야 해서, 화면에 답하는 프로세스가 그동안 다른 장도 못 준다 (재 보니 한 장 1~2.5초). 그리는 일은 미리 그리기 프로세스가 한다
 */
export async function forestTileNow(z: number, x: number, y: number, month: number): Promise<Uint8Array | null> {
  if (z < 12 || z > 16) return EMPTY;
  const key = `${month}_${z}_${x}_${y}`;
  const mem = drawn.get(key);
  if (mem) return mem;
  if (!drawing.has(key) && (await stat(join(TILE_DIR, `${key}.png`)).catch(() => null))) return forestTile(z, x, y, month).catch(() => null);
  return null;
}

async function drawForest(z: number, x: number, y: number, month: number): Promise<Uint8Array> {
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
  // 얼룩의 크기: 줌 15 에서 한 화소(약 5 m)가 나무 한두 그루
  const grain = 2 ** (15 - z);
  const gx = x * SIZE, gy = y * SIZE;
  const mixA = HABITS.broad.year[month], mixB = HABITS.pine.year[month];
  const mixT: Tint = [0, 0, 0, 0];
  for (const s of stands) {
    const name = habitOf(s.kind, s.sp);
    if (!name) continue;
    const mixed = name === 'mixed';
    const habit = mixed ? HABITS.broad : HABITS[name];
    const tint = mixed ? (mixA ?? mixB) : habit.year[month];
    if (!tint) continue;
    // 나무가 성긴 숲은 바닥이 더 보인다: 덧입힘도 옅게
    const thin = s.dn === '소' ? 0.6 : s.dn === '중' ? 0.85 : 1;
    const bare = habit.bare && (month === 12 || month <= 3);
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
            let t = tint, a = tint[3] * thin, lift = 0;
            const wx = (gx + col) * grain, wy = (gy + row) * grain;
            let leafless = bare;
            if (mixed) {
              // 혼효림: 침엽수와 활엽수가 무리 지어 섞여 있다 (20~40 m 무리가 부드럽게 이어진다)
              const w = Math.min(1, Math.max(0, (cloud(wx, wy, 5) * 0.65 + cloud(wx + 91, wy + 37, 11) * 0.35 - 0.36) / 0.28));
              // 침엽수 쪽에 덧입힐 색이 없는 달(봄·가을)에는 그 무리는 사진 그대로 둔다
              const p = mixA ?? mixB;
              if (!p) continue;
              const q = mixB ?? [p[0], p[1], p[2], 0];
              mixT[0] = p[0] + (q[0] - p[0]) * w; mixT[1] = p[1] + (q[1] - p[1]) * w; mixT[2] = p[2] + (q[2] - p[2]) * w;
              t = mixT; a = (p[3] + (q[3] - p[3]) * w) * thin;
              leafless = bare && w < 0.5;
            }
            if (leafless) {
              // 앙상한 숲: 가지 사이로 바닥이 비친다 (고운 얼룩 + 큰 얼룩)
              const r = hash(Math.floor(wx), Math.floor(wy)) * 0.5 + cloud(wx + 13, wy + 57, 6) * 0.5;
              a *= 0.86 + r * 0.24;
              lift = (r - 0.5) * 18;
            }
            const alpha = Math.round(255 * Math.min(0.8, a));
            if (out[i + 3] >= alpha) continue; // 겹친 조각은 진한 쪽 하나만
            out[i] = Math.max(0, Math.min(255, t[0] + lift)); out[i + 1] = Math.max(0, Math.min(255, t[1] + lift)); out[i + 2] = Math.max(0, Math.min(255, t[2] + lift)); out[i + 3] = alpha;
            any = true;
          }
        }
      }
    }
  }
  return any ? encodePng(out, SIZE, SIZE) : EMPTY;
}
