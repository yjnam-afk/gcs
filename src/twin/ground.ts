/**
 * 디지털 트윈 바닥 그림 타일 (/twin/ground/{z}/{x}/{y}.png).
 * 사내 토지피복·도로 면·하천 면을 실제 재질 텍스처(CC0, Poly Haven)로 칠한다. 위성 사진을 쓰지 않는다.
 *  - 텍스처는 실제 크기(m)로 지구 고정 좌표에 깔아 타일 경계에서 이어진다
 *  - 멀리서 보는 단계(줌 < 15)는 자료가 너무 많아 위성 사진으로 넘긴다
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { crc32, deflate, deflateSync } from 'node:zlib';
import { politeFetch } from './dem';
import { tileBounds } from './geo';
import { hdMarksIn, hdReady, hdRoadsIn, type MarkArea, type MarkLine } from './hdmap';
import { wantHdmap } from './hdmapAuto';

export const GROUND_MIN_ZOOM = 15;
/** 타일 한 변 픽셀. 가까이서 보는 단계(줌 16 이상)는 512 로 그려 도로 표시선이 보이게 한다 */
const sizeFor = (z: number): number => (z >= 16 ? 512 : 256);
const TEX = 512;
const GATEWAY = (process.env.TWIN_GATEWAY_URL ?? 'http://10.0.120.204').replace(/\/$/, '');
const SATELLITE = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}';

type Rgb = [number, number, number];
interface Surface {
  texture: string;
  /** 텍스처 한 장이 덮는 실제 크기 (m) */
  sizeM: number;
  /** 색 보정 (곱) */
  tint: Rgb;
}

const S = (texture: string, sizeM: number, tint: Rgb = [1, 1, 1]): Surface => ({ texture, sizeM, tint });
const ASPHALT = S('asphalt_02', 5, [0.85, 0.85, 0.87]);
const PAVERS = S('brick_pavement_02', 2.4);
const CONCRETE = S('concrete_tiles', 3.5, [1.18, 1.17, 1.13]);
const GRASS = S('leafy_grass', 3);
const FOREST = S('leafy_grass', 4, [0.62, 0.72, 0.58]);
const SOIL = S('brown_mud_dry', 4);
const FIELD = S('brown_mud_dry', 5, [0.85, 0.92, 0.7]);
const TRACK = S('brown_mud_dry', 4, [1.1, 0.8, 0.65]);
/** 철도 부지 (토지피복 153). 차도와 같은 색이면 철길이 도로에 묻힌다 */
const RAIL = S('concrete_tiles', 6, [0.92, 0.86, 0.8]);
const GREENHOUSE = S('concrete_tiles', 6, [1.25, 1.27, 1.28]);
/** 연석·방호 시설 (콘크리트 색) */
const CURB: Rgb = [176, 174, 168];
const WATER: Surface = { texture: '', sizeM: 1, tint: [0.16, 0.26, 0.27] };
/** 자전거도로 (구분 색 지도에서만 따로 칠한다) */
const BIKE = S('asphalt_02', 5, [0.85, 0.85, 0.87]);

/**
 * 구분 색 (웹 지도 바닥): 실제 겉모습이 아니라 '무엇인지' 를 색으로 가른다.
 * 면의 위치·경계는 측량 자료 그대로이고 색만 범례다. 차도와 보도가 한눈에 갈려야 도로 폭이 읽힌다.
 */
const MAP_COLOR = new Map<Surface, Rgb>([
  // 실제 땅에 가까운 낮은 채도. 차도만 어둡게 두어 도로 폭이 읽히게 한다
  [ASPHALT, [56, 58, 64]], [PAVERS, [164, 156, 144]], [BIKE, [146, 92, 78]], [CONCRETE, [148, 146, 140]], [GREENHOUSE, [158, 170, 172]],
  [GRASS, [100, 122, 86]], [FOREST, [62, 90, 66]], [FIELD, [146, 146, 108]], [SOIL, [138, 124, 102]], [TRACK, [148, 104, 90]], [WATER, [66, 100, 124]], [RAIL, [110, 98, 118]],
]);
/** 지금 그리는 타일이 구분 색인지 (pixelM 처럼 쉬었다 돌아오면 되돌려 놓는다) */
let mapColors = false;

/** 토지피복 세분류(l3_code) → 바닥 재질 */
function surfaceFor(l3: string): Surface {
  if (l3 === '153') return RAIL;
  if (l3 === '154' || l3.startsWith('15')) return ASPHALT;
  if (l3 === '112' || l3 === '141') return PAVERS;
  if (l3.startsWith('1')) return CONCRETE;
  if (l3 === '231') return GREENHOUSE;
  if (l3.startsWith('2')) return FIELD;
  if (l3.startsWith('3')) return FOREST;
  if (l3.startsWith('4') || l3.startsWith('5')) return GRASS;
  if (l3 === '622') return TRACK;
  if (l3.startsWith('6')) return SOIL;
  if (l3.startsWith('7')) return WATER;
  return CONCRETE;
}

/** 원본 텍스처 평균색이 모두 갈색 쪽이라, 무늬는 살리고 평균색만 실제 바닥 색으로 맞춘다 */
const TARGET: Record<string, Rgb> = {
  asphalt_02: [68, 70, 74],
  brick_pavement_02: [124, 120, 114],
  concrete_tiles: [112, 112, 108],
  leafy_grass: [66, 88, 50],
  brown_mud_dry: [128, 112, 88],
};
function recolor(px: Uint8Array, target: Rgb | undefined) {
  if (!target) return;
  const n = px.length / 3;
  const mean = [0, 0, 0];
  for (let i = 0; i < px.length; i += 1) mean[i % 3] += px[i];
  // 밝기 대비는 유지하고 색만 바꾼다: 휘도 비율 × 목표색
  const lum = (mean[0] * 0.3 + mean[1] * 0.59 + mean[2] * 0.11) / n || 1;
  for (let i = 0; i < px.length; i += 3) {
    const l = (px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11) / lum;
    const k = 0.35 + 0.65 * l; // 대비를 조금 줄여 얼룩을 누그러뜨림
    px[i] = Math.min(255, target[0] * k);
    px[i + 1] = Math.min(255, target[1] * k);
    px[i + 2] = Math.min(255, target[2] * k);
  }
}

/** 텍스처와 밉맵 (512, 256, … 1). 픽셀 하나가 덮는 땅 크기에 맞는 단계를 써서 지글거림을 막는다 */
const textures = new Map<string, Uint8Array[]>();
function texture(name: string): Uint8Array[] {
  let levels = textures.get(name);
  if (!levels) {
    const base = new Uint8Array(readFileSync(join(process.cwd(), 'public', 'textures', 'ground', `${name}.rgb512`)));
    recolor(base, TARGET[name]);
    levels = [base];
    for (let size = TEX / 2; size >= 1; size /= 2) {
      const src = levels[levels.length - 1];
      const dst = new Uint8Array(size * size * 3);
      for (let y = 0; y < size; y += 1) for (let x = 0; x < size; x += 1) for (let c = 0; c < 3; c += 1) {
        const a = ((y * 2) * size * 2 + x * 2) * 3 + c;
        const b = ((y * 2 + 1) * size * 2 + x * 2) * 3 + c;
        dst[(y * size + x) * 3 + c] = (src[a] + src[a + 3] + src[b] + src[b + 3]) >> 2;
      }
      levels.push(dst);
    }
    textures.set(name, levels);
  }
  return levels;
}

/** 이번 타일의 픽셀 하나가 덮는 땅 크기 (m) */
let pixelM = 1;

// ---------------------------------------------------------------- 자료 (줌 15 타일 단위로 받아 아래 단계가 함께 쓴다)

interface Feature {
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown> | null;
}
interface Layered {
  rings: number[][][];
  surface: Surface;
  order: number;
}
const featureCache = new Map<string, Promise<Layered[]>>();

/**
 * 한 층의 자료. 못 받았으면 던진다: 빈 목록으로 넘기면 토지피복·도로가 빠진 바닥이 만들어져 캐시에 남는다
 * (타일을 한꺼번에 만들 때 응답 본문을 읽다가 시간 초과가 나서 회색 맨바닥이 생겼다).
 */
async function layer(name: string, bbox: string): Promise<Feature[]> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await politeFetch(`${GATEWAY}/collections/${name}/items?bbox=${bbox}&crs=4326&out_crs=4326&limit=5000`);
      if (res.status === 404) return []; // 그 층이 없는 서버
      if (!res.ok) throw new Error(`${name} 응답 ${res.status}`);
      return ((await res.json()) as { features?: Feature[] }).features ?? [];
    } catch (err) {
      last = err;
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw last instanceof Error ? last : new Error(`${name} 자료를 받지 못함`);
}

/** 도로 중심선 자료(road_line)의 차로 수·폭. 실측 차선이 없는 도로에 차로 나눔 선을 긋는 데 쓴다 */
interface LaneHint { path: number[][]; widthM: number; lanes: number; oneWay: boolean; bbox: [number, number, number, number] }
const laneHintCache = new Map<string, Promise<LaneHint[]>>();
function laneHints15(x15: number, y15: number): Promise<LaneHint[]> {
  const key = `${x15}/${y15}`;
  let hit = laneHintCache.get(key);
  if (!hit) {
    const b = tileBounds(GROUND_MIN_ZOOM, x15, y15);
    hit = layer('road_line', [b.west, b.south, b.east, b.north].map((v) => v.toFixed(6)).join(',')).then((lines) => {
      const out: LaneHint[] = [];
      for (const f of lines) {
        const p = (f.properties ?? {}) as Record<string, unknown>;
        const widthM = Number(p['도로폭']);
        const lanesRaw = Number(p['차로수']);
        const lanes = lanesRaw >= 1 ? lanesRaw : 1; // 골목(1차로·차로 수 없음)도 남긴다: 차도 면을 칠하는 데 쓴다
        const g = f.geometry;
        if (!(widthM > 0) || !g) continue;
        const paths = g.type === 'LineString' ? [g.coordinates as number[][]] : g.type === 'MultiLineString' ? (g.coordinates as number[][][]) : [];
        for (const path of paths) {
          if (path.length < 2) continue;
          let w = 180, s = 90, e = -180, n = -90;
          for (const [lon, lat] of path) { w = Math.min(w, lon); e = Math.max(e, lon); s = Math.min(s, lat); n = Math.max(n, lat); }
          out.push({ path, widthM, lanes, oneWay: p['일방통행'] === '일방통행', bbox: [w, s, e, n] });
        }
      }
      return out;
    });
    hit.catch(() => laneHintCache.delete(key));
    laneHintCache.set(key, hit);
    if (laneHintCache.size > 200) laneHintCache.delete(laneHintCache.keys().next().value as string);
  }
  return hit;
}

function polygons(f: Feature): number[][][][] {
  const g = f.geometry;
  if (g?.type === 'Polygon') return [g.coordinates as number[][][]];
  if (g?.type === 'MultiPolygon') return g.coordinates as number[][][][];
  return [];
}

/**
 * 칸(과 조금의 여유)으로 자른 다각형. 원본은 강 하나·숲 하나가 수십 km 짜리 한 덩어리로 와서, 칸 하나에 수 MB 가 남고
 * 그림 한 장을 그릴 때마다 칸 밖의 꼭짓점까지 다 훑는다. 자른 자리는 칸 밖이라 그림에는 나타나지 않는다
 */
export function clipRings(rings: number[][][], west: number, south: number, east: number, north: number): number[][][] {
  const out: number[][][] = [];
  for (const ring of rings) {
    let pts = ring;
    for (let side = 0; side < 4 && pts.length; side += 1) {
      const axis = side < 2 ? 0 : 1;
      const at = [west, east, south, north][side];
      const keep = side % 2 === 0 ? (p: number[]): boolean => p[axis] >= at : (p: number[]): boolean => p[axis] <= at;
      if (pts.every(keep)) continue;
      const next: number[][] = [];
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
        const a = pts[j], b = pts[i];
        const ka = keep(a), kb = keep(b);
        if (ka !== kb) {
          const t = (at - a[axis]) / (b[axis] - a[axis]);
          next.push(axis === 0 ? [at, a[1] + (b[1] - a[1]) * t] : [a[0] + (b[0] - a[0]) * t, at]);
        }
        if (kb) next.push(b);
      }
      pts = next;
    }
    if (pts.length >= 3) out.push(pts);
  }
  return out;
}

function features15(x15: number, y15: number): Promise<Layered[]> {
  const key = `${x15}/${y15}`;
  let hit = featureCache.get(key);
  if (!hit) {
    const b = tileBounds(GROUND_MIN_ZOOM, x15, y15);
    const bbox = [b.west, b.south, b.east, b.north].map((v) => v.toFixed(6)).join(',');
    hit = Promise.all([layer('landcover', bbox), layer('road_area', bbox), layer('river_area', bbox)]).then(([lc, road, river]) => {
      const out: Layered[] = [];
      const padX = (b.east - b.west) * 0.03, padY = (b.north - b.south) * 0.03;
      const cut = (f: Feature): number[][][][] => polygons(f).map((p) => clipRings(p, b.west - padX, b.south - padY, b.east + padX, b.north + padY)).filter((p) => p.length);
      for (const f of lc) for (const p of cut(f)) out.push({ rings: p, surface: surfaceFor(String(f.properties?.l3_code ?? '')), order: 0 });
      // 강 위의 도로 면은 다리다: 물을 먼저 칠하고 도로를 그 위에 칠한다 (반대로 하면 다리 상판이 물에 덮여 사라진다)
      for (const f of road) for (const p of cut(f)) out.push({ rings: p, surface: ASPHALT, order: 2 });
      for (const f of river) for (const p of cut(f)) out.push({ rings: p, surface: WATER, order: 1 });
      return out.sort((a, b) => a.order - b.order);
    });
    hit.catch(() => featureCache.delete(key));
    featureCache.set(key, hit);
    if (featureCache.size > 200) featureCache.delete(featureCache.keys().next().value as string);
  }
  return hit;
}

// ---------------------------------------------------------------- 그리기

const EARTH = 40_075_016.686;
/** 경도·위도 → 이 타일 안 픽셀 (웹 메르카토르) */
function toPixel(z: number, x: number, y: number, SIZE: number) {
  const n = 2 ** z;
  return (lon: number, lat: number): [number, number] => {
    const mx = ((lon + 180) / 360) * n;
    const s = Math.sin((lat * Math.PI) / 180);
    const my = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
    return [(mx - x) * SIZE, (my - y) * SIZE];
  };
}

/** 픽셀 하나를 재질로 칠한다. 텍스처 좌표는 지구 고정 메르카토르 m 기준 → 타일 경계에서 이어진다 */
function shade(out: Uint8Array, i: number, s: Surface, worldX: number, worldY: number): void {
  if (mapColors) {
    // 색은 구분 색, 결은 실제 재질 사진의 밝기 무늬 (민무늬 색판은 지도처럼 보인다)
    const c = MAP_COLOR.get(s) ?? [186, 186, 180];
    let g = 1;
    if (s.texture) {
      const levels = texture(s.texture);
      const level = Math.max(0, Math.min(levels.length - 1, Math.floor(Math.log2(Math.max(1, (pixelM / s.sizeM) * TEX)))));
      const t = levels[level];
      const size = TEX >> level;
      const k = (((((((worldY / s.sizeM) % 1) + 1) % 1) * size) | 0) * size + ((((((worldX / s.sizeM) % 1) + 1) % 1) * size) | 0)) * 3;
      const mean = levels[levels.length - 1];
      const lum = (t[k] * 0.3 + t[k + 1] * 0.59 + t[k + 2] * 0.11) / Math.max(1, mean[0] * 0.3 + mean[1] * 0.59 + mean[2] * 0.11);
      g = Math.max(0.72, Math.min(1.28, 0.45 + 0.55 * lum));
    } else g = 0.94 + 0.06 * Math.sin(worldX * 0.9) * Math.sin(worldY * 0.7);
    out[i] = Math.min(255, c[0] * g); out[i + 1] = Math.min(255, c[1] * g); out[i + 2] = Math.min(255, c[2] * g);
    // 숲·풀·밭·맨땅·물은 비워 둔다: 그 자리는 밑에 깔린 실제 항공사진이 보인다 (칠한 색보다 사진이 실제 땅이다)
    out[i + 3] = s === GRASS || s === FOREST || s === FIELD || s === SOIL || s === WATER ? 0 : 255;
    return;
  }
  if (!s.texture) {
    // 물: 잔잔한 얼룩만
    const w = 0.92 + 0.08 * Math.sin(worldX * 0.9) * Math.sin(worldY * 0.7);
    out[i] = Math.min(255, 255 * s.tint[0] * w);
    out[i + 1] = Math.min(255, 255 * s.tint[1] * w);
    out[i + 2] = Math.min(255, 255 * s.tint[2] * w);
    out[i + 3] = 255;
    return;
  }
  const levels = texture(s.texture);
  const texelsPerPixel = (pixelM / s.sizeM) * TEX;
  const level = Math.max(0, Math.min(levels.length - 1, Math.floor(Math.log2(Math.max(1, texelsPerPixel)))));
  const t = levels[level];
  const size = TEX >> level;
  const u = ((((worldX / s.sizeM) % 1) + 1) % 1) * size;
  const v = ((((worldY / s.sizeM) % 1) + 1) % 1) * size;
  const k = ((v | 0) * size + (u | 0)) * 3;
  out[i] = Math.min(255, t[k] * s.tint[0]);
  out[i + 1] = Math.min(255, t[k + 1] * s.tint[1]);
  out[i + 2] = Math.min(255, t[k + 2] * s.tint[2]);
  out[i + 3] = 255;
}

/**
 * 면을 먼저 정하고 색은 마지막에 한 번만 칠한다.
 * 겹친 면마다 픽셀의 무늬를 계산하면 같은 자리를 여러 번 칠하고, 비워 둘 숲·밭·물까지 다 칠한 뒤 지우게 된다 (한 장에 드는 시간의 절반이 그것이었다).
 * plane 에는 픽셀마다 면의 번호를 적는다. 0 = 자료가 없는 곳의 바탕(콘크리트)
 */
const PLANE: Surface[] = [CONCRETE, ASPHALT, PAVERS, GRASS, FOREST, SOIL, FIELD, TRACK, RAIL, GREENHOUSE, WATER, BIKE];
const PLANE_ID = new Map(PLANE.map((v, i) => [v, i]));
const SEE_THROUGH = new Set([GRASS, FOREST, FIELD, SOIL, WATER]);
function paintPlane(out: Uint8Array, plane: Uint8Array, SIZE: number, world: (x: number, y: number) => [number, number]): void {
  if (!mapColors) {
    for (let py = 0; py < SIZE; py += 1) for (let pxl = 0; pxl < SIZE; pxl += 1) {
      const [wx, wy] = world(pxl + 0.5, py + 0.5);
      shade(out, (py * SIZE + pxl) * 4, PLANE[plane[py * SIZE + pxl]], wx, wy);
    }
    return;
  }
  // 구분 색: 면마다 한 번만 구해도 되는 것(무늬 단계·평균 밝기·가로세로 자리)을 미리 구해 둔다. 식은 shade() 와 같다
  const ready = PLANE.map((s) => {
    if (SEE_THROUGH.has(s)) return null; // 비워 둔다 (밑의 항공사진이 보인다)
    const levels = texture(s.texture);
    const level = Math.max(0, Math.min(levels.length - 1, Math.floor(Math.log2(Math.max(1, (pixelM / s.sizeM) * TEX)))));
    const size = TEX >> level;
    const mean = levels[levels.length - 1];
    const at = (metres: number): number => ((((metres / s.sizeM) % 1) + 1) % 1) * size | 0;
    const cols = new Int32Array(SIZE), rows = new Int32Array(SIZE);
    for (let i = 0; i < SIZE; i += 1) { cols[i] = at(world(i + 0.5, 0)[0]) * 3; rows[i] = at(world(0, i + 0.5)[1]) * size * 3; }
    return { t: levels[level], c: MAP_COLOR.get(s) ?? ([186, 186, 180] as Rgb), div: Math.max(1, mean[0] * 0.3 + mean[1] * 0.59 + mean[2] * 0.11), cols, rows };
  });
  for (let py = 0, i = 0; py < SIZE; py += 1) for (let pxl = 0; pxl < SIZE; pxl += 1, i += 4) {
    const r = ready[plane[i >> 2]];
    if (!r) continue;
    const { t, c } = r;
    const k = r.rows[py] + r.cols[pxl];
    const g = Math.max(0.72, Math.min(1.28, 0.45 + 0.55 * ((t[k] * 0.3 + t[k + 1] * 0.59 + t[k + 2] * 0.11) / r.div)));
    out[i] = Math.min(255, c[0] * g); out[i + 1] = Math.min(255, c[1] * g); out[i + 2] = Math.min(255, c[2] * g);
    out[i + 3] = 255;
  }
}

/** 다각형(구멍 포함)을 짝홀 규칙으로 칠한다. plane 을 주면 색 대신 면의 번호만 적는다 */
function fill(out: Uint8Array, SIZE: number, rings: number[][][], s: Surface, px: (lon: number, lat: number) => [number, number], world: (x: number, y: number) => [number, number], mask?: Uint8Array, maskValue = 0, paint?: (k: number) => void, plane?: Uint8Array): void {
  const id = PLANE_ID.get(s) ?? 0;
  const pr = rings.map((r) => r.map(([lon, lat]) => px(lon, lat)));
  let minY = Infinity;
  let maxY = -Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const r of pr) for (const [x, y] of r) {
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
  }
  if (maxY < 0 || minY >= SIZE || maxX < 0 || minX >= SIZE) return;
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(SIZE - 1, Math.ceil(maxY));
  // 변을 걸치는 행마다 미리 나눠 담는다 (큰 다각형도 변 수 + 교차 수 만큼만 일한다)
  const rows: number[][] = Array.from({ length: y1 - y0 + 1 }, () => []);
  for (const r of pr) {
    for (let i = 0, j = r.length - 1; i < r.length; j = i, i += 1) {
      const [xi, yi] = r[i];
      const [xj, yj] = r[j];
      if (yi === yj) continue;
      const lo = Math.max(y0, Math.ceil(Math.min(yi, yj) - 0.5));
      const hi = Math.min(y1, Math.ceil(Math.max(yi, yj) - 0.5) - 1);
      for (let py = lo; py <= hi; py += 1) {
        const cy = py + 0.5;
        rows[py - y0].push(xi + ((cy - yi) / (yj - yi)) * (xj - xi));
      }
    }
  }
  for (let py = y0; py <= y1; py += 1) {
    const xs = rows[py - y0];
    if (xs.length < 2) continue;
    const cy = py + 0.5;
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const a = Math.max(0, Math.ceil(xs[k] - 0.5));
      const b = Math.min(SIZE - 1, Math.floor(xs[k + 1] - 0.5));
      if (plane) {
        if (b < a) continue;
        plane.fill(id, py * SIZE + a, py * SIZE + b + 1);
        mask?.fill(maskValue, py * SIZE + a, py * SIZE + b + 1);
        continue;
      }
      for (let pxl = a; pxl <= b; pxl += 1) {
        if (paint) {
          paint((py * SIZE + pxl) * 4);
          continue;
        }
        const [wx, wy] = world(pxl + 0.5, cy);
        shade(out, (py * SIZE + pxl) * 4, s, wx, wy);
        if (mask) mask[py * SIZE + pxl] = maskValue;
      }
    }
  }
}

const WHITE: Rgb = [222, 222, 216];
const YELLOW: Rgb = [226, 178, 44];
const BLUE: Rgb = [70, 120, 220];

/**
 * 꺾은선을 옆으로 offsetPx 만큼 옮겨 굵기 widthPx 로 칠한다 (mask 를 주면 그 위에만). dash 가 있으면 [칠, 빈] 길이(px)로 끊는다.
 * 선이 픽셀보다 가늘어도 덮는 비율만큼 섞어 흐리게나마 보이게 한다.
 */
function stroke(out: Uint8Array, SIZE: number, mask: Uint8Array | null, pts: [number, number][], offsetPx: number, widthPx: number, color: Rgb, alpha: number, dash: [number, number] | null): void {
  let run = 0;
  const half = widthPx / 2;
  for (let i = 0; i + 1 < pts.length; i += 1) {
    const dx = pts[i + 1][0] - pts[i][0];
    const dy = pts[i + 1][1] - pts[i][1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const ux = dx / len;
    const uy = dy / len;
    const ax = pts[i][0] - uy * offsetPx;
    const ay = pts[i][1] + ux * offsetPx;
    const start = run;
    run += len;
    // 타일과 겹치는 구간만 (선분을 타일 근처로 자른다)
    const pad = half + 1.5;
    let t0 = 0;
    let t1 = len;
    for (const [p, d] of [[ax, ux], [ay, uy]] as const) {
      if (Math.abs(d) < 1e-9) {
        if (p < -pad || p > SIZE + pad) t1 = -1;
        continue;
      }
      const a = (-pad - p) / d;
      const b = (SIZE + pad - p) / d;
      t0 = Math.max(t0, Math.min(a, b));
      t1 = Math.min(t1, Math.max(a, b));
    }
    if (t1 <= t0) continue;
    // 긴 선분은 잘게 나눠 작은 상자만 훑는다
    const STEP = 24;
    for (let s0 = t0; s0 < t1; s0 += STEP) {
      const s1 = Math.min(t1, s0 + STEP);
      const x0 = ax + ux * s0, y0 = ay + uy * s0, x1 = ax + ux * s1, y1 = ay + uy * s1;
      const minX = Math.max(0, Math.floor(Math.min(x0, x1) - pad));
      const maxX = Math.min(SIZE - 1, Math.ceil(Math.max(x0, x1) + pad));
      const minY = Math.max(0, Math.floor(Math.min(y0, y1) - pad));
      const maxY = Math.min(SIZE - 1, Math.ceil(Math.max(y0, y1) + pad));
      for (let py = minY; py <= maxY; py += 1) for (let pxl = minX; pxl <= maxX; pxl += 1) {
        if (mask && !mask[py * SIZE + pxl]) continue;
        const rx = pxl + 0.5 - ax;
        const ry = py + 0.5 - ay;
        const along = rx * ux + ry * uy;
        if (along < s0 || along >= s1) continue;
        if (dash && (start + along) % (dash[0] + dash[1]) >= dash[0]) continue;
        const dist = Math.abs(rx * -uy + ry * ux);
        const cover = Math.min(1, Math.max(0, half + 0.5 - dist)) * Math.min(1, widthPx);
        if (cover <= 0) continue;
        const a = cover * alpha;
        const k = (py * SIZE + pxl) * 4;
        out[k] = out[k] * (1 - a) + color[0] * a;
        out[k + 1] = out[k + 1] * (1 - a) + color[1] * a;
        out[k + 2] = out[k + 2] * (1 - a) + color[2] * a;
        if (out[k + 3] < 255 * a) out[k + 3] = 255 * a; // 포장면 자료가 없는 자리(투명)에 놓인 실측 선도 보이게
      }
    }
  }
}

/**
 * 실측 차선 한 줄 (정밀도로지도 B2_SURFACELINEMARK). 색·겹선·점선은 자료의 유형 코드 그대로.
 * 실제 선 폭(차선 15 cm, 정지선 45 cm 안팎)은 자료에 없어 규격값으로 그린다. 위치·모양은 실측이다.
 */
function surveyedLine(out: Uint8Array, SIZE: number, line: MarkLine, px: (lon: number, lat: number) => [number, number], mPerPx: number): void {
  const pts = line.path.map(([lon, lat]) => px(lon, lat));
  const color = line.color === 1 ? YELLOW : line.color === 3 ? BLUE : WHITE;
  const realM = line.kind === 530 ? 0.45 : 0.15;
  const widthPx = Math.max(realM / mPerPx, 0.9);
  const alpha = mPerPx <= 0.7 ? 0.92 : 0.7;
  // 점선: 차선은 3 m 칠 · 5 m 빈, 유도선은 0.5 m 씩
  const dash: [number, number] | null = line.dashed ? (line.kind === 525 ? [0.5 / mPerPx, 0.5 / mPerPx] : [3 / mPerPx, 5 / mPerPx]) : null;
  if (line.double) {
    stroke(out, SIZE, null, pts, -0.15 / mPerPx, widthPx, color, alpha, dash);
    stroke(out, SIZE, null, pts, 0.15 / mPerPx, widthPx, color, alpha, dash);
  } else stroke(out, SIZE, null, pts, 0, widthPx, color, alpha, dash);
}

/** 실측 노면 표시 면 (정밀도로지도 B3_SURFACEMARK: 횡단보도·화살표·정차금지대 등). 측량된 외곽 그대로 칠한다 */
function surveyedArea(out: Uint8Array, SIZE: number, area: MarkArea, px: (lon: number, lat: number) => [number, number], mPerPx: number): void {
  // 정차금지지대(524)는 안쪽이 빗금인 넓은 구역이다. 빗금 한 줄 한 줄은 자료에 없으므로 측량된 테두리만 긋는다 (통째로 칠하면 흰 판이 된다)
  // 자전거횡단도(534)도 실제로는 양옆 선만 있는 구역이라 테두리만 긋는다
  if (area.kind === 524 || area.kind === 534) {
    for (const ring of area.rings) stroke(out, SIZE, null, ring.map(([lon, lat]) => px(lon, lat)), 0, Math.max(0.15 / mPerPx, 0.9), WHITE, 0.8, null);
    return;
  }
  const color = WHITE;
  const a = area.kind === 5321 ? 0.6 : 0.85;
  fill(out, SIZE, area.rings, CONCRETE, px, () => [0, 0], undefined, 0, (k) => {
    out[k] = out[k] * (1 - a) + color[0] * a;
    out[k + 1] = out[k + 1] * (1 - a) + color[1] * a;
    out[k + 2] = out[k + 2] * (1 - a) + color[2] * a;
    if (out[k + 3] < 255 * a) out[k + 3] = 255 * a;
  });
}

function pngRows(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const raw = new Uint8Array((w * 4 + 1) * h);
  for (let y = 0; y < h; y += 1) {
    raw[y * (w * 4 + 1)] = 0;
    raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  }
  return raw;
}
export function encodePng(rgba: Uint8Array, w: number, h: number): Uint8Array {
  return wrapPng(deflateSync(pngRows(rgba, w, h), { level: 6 }), w, h);
}
/** 압축은 다른 코어에 맡긴다: 그동안 이 프로세스는 다음 장을 그린다 */
const deflateAsync = promisify(deflate) as (data: Uint8Array, options: { level: number }) => Promise<Uint8Array>;
async function encodePngAsync(rgba: Uint8Array, w: number, h: number): Promise<Uint8Array> {
  return wrapPng(await deflateAsync(pngRows(rgba, w, h), { level: 6 }), w, h);
}
function wrapPng(packed: Uint8Array, w: number, h: number): Uint8Array {
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const v = new DataView(out.buffer);
    v.setUint32(0, data.length);
    for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', packed), chunk('IEND', new Uint8Array())];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const png = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    png.set(p, o);
    o += p.length;
  }
  return png;
}

/** 바닥 그림 타일. 줌 15 미만이면 위성 사진 주소를 돌려준다 (넘겨주기) */
const bboxes = new WeakMap<number[][][], [number, number, number, number]>();
function bboxOf(rings: number[][][]): [number, number, number, number] {
  let bb = bboxes.get(rings);
  if (!bb) {
    bb = [Infinity, Infinity, -Infinity, -Infinity];
    for (const r of rings) for (const [lon, lat] of r) {
      if (lon < bb[0]) bb[0] = lon;
      if (lat < bb[1]) bb[1] = lat;
      if (lon > bb[2]) bb[2] = lon;
      if (lat > bb[3]) bb[3] = lat;
    }
    bboxes.set(rings, bb);
  }
  return bb;
}

export async function groundTile(z: number, x: number, y: number, style: 'real' | 'map' = 'real', gate?: () => Promise<void>): Promise<{ png: Uint8Array; /** 자료 일부를 받지 못한 그림: 보여 주되 저장하지 않는다 */ incomplete: boolean } | { redirect: string }> {
  let incomplete = false;
  if (z < GROUND_MIN_ZOOM - 2) return { redirect: SATELLITE.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y)) };
  const SIZE = sizeFor(z);
  let list: Layered[];
  if (z >= GROUND_MIN_ZOOM) {
    const shift = z - GROUND_MIN_ZOOM;
    list = await features15(x >> shift, y >> shift);
  } else {
    // 넓은 타일(줌 13·14): 덮는 줌 15 칸들의 자료를 모아 그린다
    const m = 2 ** (GROUND_MIN_ZOOM - z);
    const parts = await Promise.all(Array.from({ length: m * m }, (_, i) => features15(x * m + (i % m), y * m + Math.floor(i / m))));
    list = parts.flat().sort((a, b2) => a.order - b2.order);
  }
  const out = new Uint8Array(SIZE * SIZE * 4);
  const px = toPixel(z, x, y, SIZE);
  // 픽셀 → 지구 고정 메르카토르 m (텍스처 좌표). 위도에 따른 메르카토르 늘어남을 되돌려 실제 m 에 맞춘다
  const n = 2 ** z;
  const b = tileBounds(z, x, y);
  const scale = Math.cos((((b.north + b.south) / 2) * Math.PI) / 180);
  pixelM = (EARTH * scale) / n / SIZE;
  mapColors = style === 'map';
  const world = (pxX: number, pxY: number): [number, number] => [((x + pxX / SIZE) / n) * EARTH * scale, ((y + pxY / SIZE) / n) * EARTH * scale];
  const plane = new Uint8Array(SIZE * SIZE);
  // 타일과 겹치는 것만 그린다 (경계 상자는 한 번만 계산해 둔다)
  // 그리는 일은 계산이 무겁다. 같은 프로세스가 기체 링크(텔레메트리 중계)도 맡고 있으므로,
  // 12 ms 마다 한 번씩 쉬어 다른 일이 끼어들게 한다 (안 그러면 타일을 만드는 동안 GCS 에 "수신 지연" 경고가 뜬다).
  const myPixelM = pixelM;
  const edgeLines = style === 'map' && myPixelM <= 5;
  const roadMask = edgeLines || z >= GROUND_MIN_ZOOM ? new Uint8Array(SIZE * SIZE) : null;
  let sliceStart = performance.now();
  for (const f of list) {
    const bb = bboxOf(f.rings);
    if (bb[2] < b.west || bb[0] > b.east || bb[3] < b.south || bb[1] > b.north) continue;
    // 구분 색 지도: 차도인 곳을 따로 적어 둔다 (아래에서 가장자리에 선을 두른다). 위에 다른 면이 덮이면 지운다
    fill(out, SIZE, f.rings, f.surface, px, world, roadMask ?? undefined, f.surface === ASPHALT ? 1 : 0, undefined, plane);
    if (performance.now() - sliceStart > 12) {
      await new Promise<void>((r) => setImmediate(r));
        if (gate) await gate(); // 미리 만들기는 화면이 요청한 장이 나갈 때까지 비켜 선다
      pixelM = myPixelM; // 쉬는 사이 다른 타일이 바꿔 놓았을 수 있다
      mapColors = style === 'map';
      sliceStart = performance.now();
    }
  }
  // 골목: 도로 면 자료(road_area)에는 큰길만 있다. 면이 없는 도로는 중심선 자료의 실제 도로 폭만큼 차도로 칠한다.
  // 자리는 중심선, 폭은 자료 값(도로폭)이다. 면 자료가 이미 덮은 구간은 건드리지 않는다 (면이 더 정확하다)
  if (roadMask && z >= GROUND_MIN_ZOOM) {
    const shift = z - GROUND_MIN_ZOOM;
    const lines = await laneHints15(x >> shift, y >> shift).catch(() => { incomplete = true; return [] as LaneHint[]; });
    pixelM = myPixelM;
    mapColors = style === 'map';
    const had = roadMask.slice();
    const kx = 111_320 * scale, ky = 110_540;
    const covered = (lon: number, lat: number): number => {
      const [qx, qy] = px(lon, lat);
      const ix = Math.floor(qx), iy = Math.floor(qy);
      if (ix < 0 || iy < 0 || ix >= SIZE || iy >= SIZE) return -1;
      return had[iy * SIZE + ix] ? 1 : 0;
    };
    for (const line of lines) {
      if (line.bbox[2] < b.west || line.bbox[0] > b.east || line.bbox[3] < b.south || line.bbox[1] > b.north) continue;
      const half = Math.min(60, Math.max(2, line.widthM)) / 2;
      for (let i = 0; i + 1 < line.path.length; i += 1) {
        const [x0, y0] = line.path[i], [x1, y1] = line.path[i + 1];
        const dx = (x1 - x0) * kx, dy = (y1 - y0) * ky;
        const len = Math.hypot(dx, dy);
        if (len < 0.05) continue;
        let seen = 0, on = 0;
        for (const t of [0.15, 0.5, 0.85]) {
          const c = covered(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t);
          if (c >= 0) { seen += 1; on += c; }
        }
        if (seen > 0 && on * 2 > seen) continue;
        const nx = (-dy / len) * half / kx, ny = (dx / len) * half / ky;
        fill(out, SIZE, [[[x0 + nx, y0 + ny], [x1 + nx, y1 + ny], [x1 - nx, y1 - ny], [x0 - nx, y0 - ny], [x0 + nx, y0 + ny]]], ASPHALT, px, world, roadMask, 1, undefined, plane);
        // 꺾이는 자리의 틈을 메운다 (폭이 같은 팔각형)
        const joint: number[][] = [];
        for (let a = 0; a <= 8; a += 1) joint.push([x1 + (Math.cos((a * Math.PI) / 4) * half) / kx, y1 + (Math.sin((a * Math.PI) / 4) * half) / ky]);
        fill(out, SIZE, [joint], ASPHALT, px, world, roadMask, 1, undefined, plane);
      }
      if (performance.now() - sliceStart > 12) {
        await new Promise<void>((r) => setImmediate(r));
        if (gate) await gate(); // 미리 만들기는 화면이 요청한 장이 나갈 때까지 비켜 선다
        pixelM = myPixelM;
        mapColors = style === 'map';
        sliceStart = performance.now();
      }
    }
  }
  pixelM = myPixelM;
  mapColors = style === 'map';
  paintPlane(out, plane, SIZE, world);
  // 구분 색 지도: 차도와 차도 아닌 곳이 맞닿는 자리에 밝은 선을 두른다 → 어디부터 어디까지가 도로인지 보인다.
  // 도로 면 자료는 조각조각 나뉘어 오므로 조각의 테두리를 그리면 도로를 가로지르는 금이 생긴다. 그래서 칠해진 결과에서 경계를 찾는다
  if (roadMask && edgeLines) {
    const w = Math.max(2, Math.round(0.8 / myPixelM));
    for (let py = 0; py < SIZE; py += 1) for (let pxl = 0; pxl < SIZE; pxl += 1) {
      if (!roadMask[py * SIZE + pxl]) continue;
      let edge = false;
      for (let d = 1; d <= w && !edge; d += 1) {
        edge = (pxl - d >= 0 && !roadMask[py * SIZE + pxl - d]) || (pxl + d < SIZE && !roadMask[py * SIZE + pxl + d]) || (py - d >= 0 && !roadMask[(py - d) * SIZE + pxl]) || (py + d < SIZE && !roadMask[(py + d) * SIZE + pxl]);
      }
      if (!edge) continue;
      const k = (py * SIZE + pxl) * 4;
      out[k] = 240; out[k + 1] = 240; out[k + 2] = 232;
    }
  }
  // 표시선은 픽셀이 1.3 m 보다 고울 때만 (그보다 거칠면 번져서 얼룩이 된다)
  if (myPixelM <= 1.3) {
    // 실측 자료(정밀도로지도)가 있는 도로에만 그린다. 없는 도로는 표시선 없이 둔다
    wantHdmap(b.west, b.south, b.east, b.north); // 이 자리의 실측 자료가 아직 없으면 뒤에서 받아 둔다
    await hdReady(b.west, b.south, b.east, b.north);
    const marks = hdMarksIn(b.west, b.south, b.east, b.north);
    // 실측 보도·자전거도로 면과 연석: 차도 끝(도로 폭)이 측량 위치에 놓인다
    const hd = hdRoadsIn(b.west, b.south, b.east, b.north);
    pixelM = myPixelM;
    mapColors = style === 'map';
    for (const w of hd.walks) fill(out, SIZE, w.rings, w.subType === 4 ? (mapColors ? BIKE : ASPHALT) : PAVERS, px, world);
    // 연석: 차도 끝. 구분 색에서는 밝고 굵게 그어 차도 폭이 선으로 읽히게 한다
    for (const c of hd.barriers) stroke(out, SIZE, null, c.path.map(([lon, lat]) => px(lon, lat)), 0, mapColors ? Math.max(0.3 / myPixelM, 1.3) : Math.max(0.2 / myPixelM, 0.9), mapColors ? [250, 250, 244] : CURB, mapColors ? 1 : 0.9, null);
    for (const area of marks.areas) surveyedArea(out, SIZE, area, px, myPixelM);
    for (const line of marks.lines) {
      surveyedLine(out, SIZE, line, px, myPixelM);
      if (performance.now() - sliceStart > 12) {
        await new Promise<void>((r) => setImmediate(r));
        if (gate) await gate(); // 미리 만들기는 화면이 요청한 장이 나갈 때까지 비켜 선다
        sliceStart = performance.now();
      }
    }
  }
  // 실측 차선이 없는 도로: 도로 중심선 자료의 차로 수와 폭으로 차로 나눔 선을 긋는다 (구분 색 지도에서만).
  // 차로 수·폭은 자료 값이고, 선의 자리는 폭을 차로 수로 고르게 나눈 것이다 (측량된 차선 위치가 아니다)
  if (style === 'map' && myPixelM <= 1.3) {
    const shift = Math.max(0, z - GROUND_MIN_ZOOM);
    const hints = z >= GROUND_MIN_ZOOM ? await laneHints15(x >> shift, y >> shift).catch(() => { incomplete = true; return [] as LaneHint[]; }) : [];
    if (hints.length) {
      const cellM = 12;
      const kx = 111_320 * scale, ky = 110_540;
      const cellOf = (lon: number, lat: number) => `${Math.round((lon * kx) / cellM)}/${Math.round((lat * ky) / cellM)}`;
      const surveyed = new Set<string>();
      for (const line of hdMarksIn(b.west - 0.0003, b.south - 0.0003, b.east + 0.0003, b.north + 0.0003).lines) {
        if (line.kind !== 501 && line.kind !== 503) continue;
        for (let i = 1; i < line.path.length; i += 1) {
          const [x0, y0] = line.path[i - 1], [x1, y1] = line.path[i];
          const steps = Math.max(1, Math.ceil(Math.hypot((x1 - x0) * kx, (y1 - y0) * ky) / 6));
          for (let t = 0; t <= steps; t += 1) surveyed.add(cellOf(x0 + ((x1 - x0) * t) / steps, y0 + ((y1 - y0) * t) / steps));
        }
      }
      for (const hint of hints) {
        if (hint.bbox[2] < b.west || hint.bbox[0] > b.east || hint.bbox[3] < b.south || hint.bbox[1] > b.north) continue;
        const laneM = Math.min(3.5, hint.widthM / hint.lanes);
        if (laneM < 2.5) continue; // 폭과 차로 수가 맞지 않는 자료
        let near = 0;
        for (const [lon, lat] of hint.path) if (surveyed.has(cellOf(lon, lat))) near += 1;
        if (near / hint.path.length > 0.25) continue; // 실측 차선이 이미 그려진 도로
        const pts = hint.path.map(([lon, lat]) => px(lon, lat));
        const wPx = Math.max(0.15 / myPixelM, 0.9);
        for (let i = 1; i < hint.lanes; i += 1) {
          const off = (i - hint.lanes / 2) * laneM;
          const centre = !hint.oneWay && hint.lanes % 2 === 0 && i === hint.lanes / 2;
          stroke(out, SIZE, null, pts, off / myPixelM, centre ? wPx * 1.3 : wPx, centre ? YELLOW : WHITE, 0.75, centre ? null : [3 / myPixelM, 5 / myPixelM]);
        }
        if (performance.now() - sliceStart > 12) {
          await new Promise<void>((r) => setImmediate(r));
        if (gate) await gate(); // 미리 만들기는 화면이 요청한 장이 나갈 때까지 비켜 선다
          sliceStart = performance.now();
        }
      }
    }
  }
  return { png: await encodePngAsync(out, SIZE, SIZE), incomplete };
}
