/**
 * 웹 지도(Cesium)에 얹는 것: 지형 음영 그림과 도로명·지명.
 *   /twin/hillshade/{z}/{x}/{y}.png   사내 DEM 으로 계산한 음영 (투명 PNG: 그늘은 검게, 볕 드는 비탈은 희게)
 *   /twin/names?lon=&lat=&r=          도로명(사내 road_name_section)·동 이름(adm_emd)·옛 지명(placename)
 * 지도의 지형은 꼭짓점 법선이 없어 햇빛 명암이 생기지 않는다 → 음영을 그림으로 덧씌워 능선·골짜기가 드러나게 한다.
 */
import { DEM_MAX_ZOOM, demTileStrict, heightAtOrZero, politeFetch } from './dem';
import { encodePng } from './ground';
import { tileBounds, toRad } from './geo';

const GATEWAY = (process.env.TWIN_GATEWAY_URL ?? 'http://10.0.120.204').replace(/\/$/, '');
const EARTH = 40_075_016.686;

/** 음영 타일. 그 자리에 DEM 이 없으면 null */
export async function hillshadeTile(z: number, x: number, y: number): Promise<Uint8Array | null> {
  if (z > DEM_MAX_ZOOM) return null;
  const tile = await demTileStrict(z, x, y);
  if (!tile) return null;
  const n = tile.size;
  const b = tileBounds(z, x, y);
  const cellM = (EARTH * Math.cos(toRad((b.north + b.south) / 2))) / 2 ** z / n;
  // 빛: 북서쪽 위 45° (지도 음영의 관례). 넓게 볼 때는 굴곡을 과장해야 보인다
  const exaggerate = z >= 14 ? 1.2 : z >= 12 ? 1.5 : 2;
  const lx = -Math.SQRT1_2 * Math.SQRT1_2;
  const ly = Math.SQRT1_2 * Math.SQRT1_2;
  const lz = Math.SQRT1_2;
  const out = new Uint8Array(n * n * 4);
  const h = (i: number, j: number): number => tile.heights[Math.min(n - 1, Math.max(0, j)) * n + Math.min(n - 1, Math.max(0, i))];
  for (let j = 0; j < n; j += 1) for (let i = 0; i < n; i += 1) {
    // 동쪽·북쪽 기울기 (j 는 남쪽으로 증가)
    const dzdx = ((h(i + 1, j) - h(i - 1, j)) / (2 * cellM)) * exaggerate;
    const dzdy = ((h(i, j - 1) - h(i, j + 1)) / (2 * cellM)) * exaggerate;
    const len = Math.hypot(dzdx, dzdy, 1);
    const shade = (-dzdx * lx - dzdy * ly + lz) / len; // 법선 · 빛
    const k = (j * n + i) * 4;
    // 평지(도심)의 잔 굴곡은 건드리지 않는다: 기울기가 3° 쯤 넘는 곳부터 서서히 입힌다
    const slope = Math.hypot(dzdx, dzdy) / exaggerate;
    const gain = Math.min(1, Math.max(0, (slope - 0.05) / 0.12));
    if (shade < lz) {
      out[k + 3] = Math.min(150, ((lz - shade) / lz) * 210 * gain);
    } else {
      out[k] = out[k + 1] = out[k + 2] = 255;
      out[k + 3] = Math.min(45, ((shade - lz) / (1 - lz)) * 70 * gain);
    }
  }
  return encodePng(out, n, n);
}

// ---------------------------------------------------------------- 이름

export interface MapNames {
  /** 도로: 이름, 등급(1 고속도로 · 2 대로 · 3 로 · 4 길), 폭 m, 이름표 자리 [경도, 위도, 지면 높이], 선 [경도, 위도, …] */
  roads: Array<{ name: string; cls: number; widthM: number; at: [number, number, number]; line: number[] }>;
  /** 지명: 이름, 종류(dong 동 · place 옛 지명), 자리 */
  places: Array<{ name: string; kind: 'dong' | 'place'; at: [number, number, number] }>;
  /** 도로 폭·차로 수 (사내 road_line: 수치지형도 도로중심선의 도로폭·차로수 칸. 이름 없는 단지 안 도로까지 있다) */
  widths: Array<{ name: string; widthM: number; lanes: number; oneWay: boolean; at: [number, number, number] }>;
}

interface Feature {
  geometry: { type: string; coordinates: unknown } | null;
  properties: Record<string, unknown> | null;
}

async function layer(name: string, bbox: string, limit: number): Promise<Feature[]> {
  const res = await politeFetch(`${GATEWAY}/collections/${name}/items?bbox=${bbox}&crs=4326&out_crs=4326&limit=${limit}`);
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`${name} 응답 ${res.status}`);
  return ((await res.json()) as { features?: Feature[] }).features ?? [];
}

const namesCache = new Map<string, Promise<MapNames>>();

/** 영역(가운데·반경 m) 안의 도로명과 지명. 같은 칸(약 1 km)은 한 번만 만든다 */
export function mapNames(lonDeg: number, latDeg: number, radiusM: number): Promise<MapNames> {
  const lon = Math.round(lonDeg * 100) / 100;
  const lat = Math.round(latDeg * 100) / 100;
  const r = Math.min(12_000, Math.max(1000, radiusM));
  const key = `${lon}/${lat}/${r}`;
  let hit = namesCache.get(key);
  if (!hit) {
    hit = build(lon, lat, r);
    hit.catch(() => namesCache.delete(key));
    namesCache.set(key, hit);
    if (namesCache.size > 40) namesCache.delete(namesCache.keys().next().value as string);
  }
  return hit;
}

async function build(lon: number, lat: number, r: number): Promise<MapNames> {
  const dLon = r / (111_320 * Math.cos(toRad(lat)));
  const dLat = r / 110_540;
  const box = { w: lon - dLon, s: lat - dLat, e: lon + dLon, n: lat + dLat };
  const bbox = [box.w, box.s, box.e, box.n].map((v) => v.toFixed(6)).join(',');
  const inside = (p: number[]): boolean => p[0] >= box.w && p[0] <= box.e && p[1] >= box.s && p[1] <= box.n;
  // 한 번에 하나씩 받는다 (사내 서버에 부담을 주지 않게)
  const roadsRaw = await layer('road_name_section', bbox, 3000);
  const dongs = await layer('adm_emd', bbox, 200);
  const old = await layer('placename', bbox, 500);

  const roads: MapNames['roads'] = [];
  for (const f of roadsRaw) {
    const p = f.properties ?? {};
    const name = String(p.rn ?? '').trim();
    const g = f.geometry;
    if (!name || !g) continue;
    const paths = g.type === 'LineString' ? [g.coordinates as number[][]] : g.type === 'MultiLineString' ? (g.coordinates as number[][][]) : [];
    const cls = Number(p.roa_cls_se) || 4;
    for (const path of paths) {
      // 영역 안에 든 부분만 (전국을 가로지르는 고속도로 선이 통째로 온다)
      let run: number[][] = [];
      const flush = async (): Promise<void> => {
        if (run.length >= 2) {
          let total = 0;
          const seg: number[] = [0];
          for (let i = 1; i < run.length; i += 1) {
            total += Math.hypot((run[i][0] - run[i - 1][0]) * 111_320 * Math.cos(toRad(lat)), (run[i][1] - run[i - 1][1]) * 110_540);
            seg.push(total);
          }
          // 너무 짧은 토막에는 이름표를 달지 않는다
          if (total >= (cls <= 2 ? 150 : 60)) {
            let i = 1;
            while (i < seg.length - 1 && seg[i] < total / 2) i += 1;
            const t = (total / 2 - seg[i - 1]) / Math.max(1e-6, seg[i] - seg[i - 1]);
            const at: [number, number] = [run[i - 1][0] + (run[i][0] - run[i - 1][0]) * t, run[i - 1][1] + (run[i][1] - run[i - 1][1]) * t];
            const ground = await heightAtOrZero(at[0], at[1], 14);
            roads.push({ name, cls, widthM: Number(p.road_bt) || 0, at: [at[0], at[1], ground], line: run.flatMap((q) => [Number(q[0].toFixed(6)), Number(q[1].toFixed(6))]) });
          }
        }
        run = [];
      };
      for (const q of path) {
        if (inside(q)) run.push(q);
        else await flush();
      }
      await flush();
    }
  }

  const places: MapNames['places'] = [];
  for (const f of dongs) {
    const name = String(f.properties?.name ?? '').trim();
    const g = f.geometry;
    if (!name || !g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates as number[][][]] : g.type === 'MultiPolygon' ? (g.coordinates as number[][][][]) : [];
    // 가장 큰 조각의 바깥 고리 평균점
    let best: number[][] | null = null;
    for (const poly of polys) if (!best || poly[0].length > best.length) best = poly[0];
    if (!best || !best.length) continue;
    const c = best.reduce((a, q) => [a[0] + q[0] / best!.length, a[1] + q[1] / best!.length], [0, 0]);
    if (!inside(c)) continue;
    places.push({ name, kind: 'dong', at: [c[0], c[1], await heightAtOrZero(c[0], c[1], 14)] });
  }
  for (const f of old) {
    const name = String(f.properties?.name ?? '').trim();
    const g = f.geometry;
    if (!name || !g) continue;
    const pts = g.type === 'Point' ? [g.coordinates as number[]] : g.type === 'MultiPoint' ? (g.coordinates as number[][]) : [];
    for (const q of pts) if (inside(q)) places.push({ name, kind: 'place', at: [q[0], q[1], await heightAtOrZero(q[0], q[1], 14)] });
  }
  return { roads, places, widths: [] };
}

interface Dong { name: string; full: string; polys: number[][][][] }
const dongCache = new Map<string, Promise<Dong[]>>();
const inRing = (ring: number[][], x: number, y: number): boolean => {
  let on = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) on = !on;
  }
  return on;
};
/**
 * 그 자리의 행정구역 이름 (사내 adm_emd 의 동 경계 안에 드는지로 정한다. 위치를 밖으로 내보내지 않는다).
 * 경계는 약 2 km 칸마다 한 번만 받는다. 어느 동에도 안 들면 null (바다·자료 없는 곳)
 */
export async function dongAt(lonDeg: number, latDeg: number): Promise<{ name: string; full: string } | null> {
  const CELL = 0.02;
  const i = Math.floor(lonDeg / CELL);
  const j = Math.floor(latDeg / CELL);
  const key = `${i}/${j}`;
  let hit = dongCache.get(key);
  if (!hit) {
    hit = layer('adm_emd', [i * CELL, j * CELL, (i + 1) * CELL, (j + 1) * CELL].map((v) => v.toFixed(6)).join(','), 200).then((list) => list.flatMap((f) => {
      const name = String(f.properties?.name ?? '').trim();
      const g = f.geometry;
      if (!name || !g) return [];
      const polys = g.type === 'Polygon' ? [g.coordinates as number[][][]] : g.type === 'MultiPolygon' ? (g.coordinates as number[][][][]) : [];
      return [{ name, full: String(f.properties?.full_nm ?? '').trim() || name, polys }];
    }));
    hit.catch(() => dongCache.delete(key));
    dongCache.set(key, hit);
    if (dongCache.size > 60) dongCache.delete(dongCache.keys().next().value as string);
  }
  const at = (await hit).find((d) => d.polys.some((p) => p.length > 0 && inRing(p[0], lonDeg, latDeg) && !p.slice(1).some((hole) => inRing(hole, lonDeg, latDeg))));
  return at ? { name: at.name, full: at.full } : null;
}

const widthCache = new Map<string, Promise<MapNames['widths']>>();
/**
 * 가운데에서 1.5 km 안의 도로 폭·차로 수 (사내 road_line). 같은 칸(약 500 m)은 한 번만 받는다.
 * 못 받으면 기억하지 않는다 (빈 목록을 기억하면 그 자리의 도로 폭이 계속 안 나온다).
 */
export function roadWidths(lonDeg: number, latDeg: number): Promise<MapNames['widths']> {
  const lon = Math.round(lonDeg * 200) / 200;
  const lat = Math.round(latDeg * 200) / 200;
  const key = `${lon}/${lat}`;
  let hit = widthCache.get(key);
  if (!hit) {
    hit = buildWidths(lon, lat);
    hit.catch(() => widthCache.delete(key));
    widthCache.set(key, hit);
    if (widthCache.size > 60) widthCache.delete(widthCache.keys().next().value as string);
  }
  return hit;
}

async function buildWidths(lon: number, lat: number): Promise<MapNames['widths']> {
  const widths: MapNames['widths'] = [];
  const wr = 1500;
  const wbox = [lon - wr / (111_320 * Math.cos(toRad(lat))), lat - wr / 110_540, lon + wr / (111_320 * Math.cos(toRad(lat))), lat + wr / 110_540];
  const lines = await layer('road_line', wbox.map((v) => v.toFixed(6)).join(','), 5000);
  for (const f of lines) {
    const p = (f.properties ?? {}) as Record<string, unknown>;
    const widthM = Number(p['도로폭']);
    const g = f.geometry;
    if (!(widthM > 0) || !g) continue;
    const paths = g.type === 'LineString' ? [g.coordinates as number[][]] : g.type === 'MultiLineString' ? (g.coordinates as number[][][]) : [];
    const path = paths.sort((a, b) => b.length - a.length)[0];
    if (!path || path.length < 2) continue;
    let total = 0;
    const seg: number[] = [0];
    for (let i = 1; i < path.length; i += 1) {
      total += Math.hypot((path[i][0] - path[i - 1][0]) * 111_320 * Math.cos(toRad(lat)), (path[i][1] - path[i - 1][1]) * 110_540);
      seg.push(total);
    }
    if (total < 25) continue;
    let i = 1;
    while (i < seg.length - 1 && seg[i] < total / 2) i += 1;
    const t = (total / 2 - seg[i - 1]) / Math.max(1e-6, seg[i] - seg[i - 1]);
    const at: [number, number] = [path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t, path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t];
    if (at[0] < wbox[0] || at[0] > wbox[2] || at[1] < wbox[1] || at[1] > wbox[3]) continue;
    widths.push({ name: String(p['도로명'] ?? '').trim(), widthM, lanes: Number(p['차로수']) || 0, oneWay: p['일방통행'] === '일방통행', at: [Number(at[0].toFixed(6)), Number(at[1].toFixed(6)), await heightAtOrZero(at[0], at[1], 14)] });
  }
  return widths;
}

// ---------------------------------------------------------------- 도로 정찰용 길 (도로명 구간의 실제 선형)

export interface RoadPath {
  name: string;
  /** 도로명 자료의 도로 폭 (m). 없으면 0 */
  widthM: number;
  lengthM: number;
  /** [경도, 위도, …] */
  line: number[];
}

const roadCache = new Map<string, Promise<Array<{ name: string; widthM: number; path: number[][] }>>>();

/**
 * 고른 지점에서 가장 가까운 도로(도로명 구간)를 찾아, 그 지점을 가운데로 lengthM 만큼의 길을 돌려준다.
 * 구간이 끝나면 같은 이름의 이어진 구간(끝점이 30 m 안)으로 넘어간다. 60 m 안에 도로가 없으면 null.
 */
export async function roadPath(lonDeg: number, latDeg: number, lengthM: number): Promise<RoadPath | null> {
  const len = Math.min(6000, Math.max(100, lengthM));
  const mLon = 111_320 * Math.cos(toRad(latDeg));
  const r = len / 2 + 300;
  const lon0 = Math.round(lonDeg * 200) / 200;
  const lat0 = Math.round(latDeg * 200) / 200;
  const key = `${lon0}/${lat0}/${Math.ceil(r / 500)}`;
  let hit = roadCache.get(key);
  if (!hit) {
    const rr = Math.ceil(r / 500) * 500 + 400;
    const bbox = [lon0 - rr / mLon, lat0 - rr / 110_540, lon0 + rr / mLon, lat0 + rr / 110_540].map((v) => v.toFixed(6)).join(',');
    hit = layer('road_name_section', bbox, 3000).then((features) => {
      const out: Array<{ name: string; widthM: number; path: number[][] }> = [];
      for (const f of features) {
        const g = f.geometry;
        const name = String(f.properties?.rn ?? '').trim();
        if (!g || !name) continue;
        const paths = g.type === 'LineString' ? [g.coordinates as number[][]] : g.type === 'MultiLineString' ? (g.coordinates as number[][][]) : [];
        for (const path of paths) if (path.length >= 2) out.push({ name, widthM: Number(f.properties?.road_bt) || 0, path });
      }
      return out;
    });
    hit.catch(() => roadCache.delete(key));
    roadCache.set(key, hit);
    if (roadCache.size > 30) roadCache.delete(roadCache.keys().next().value as string);
  }
  const roads = await hit;
  const X = (p: number[]): number => (p[0] - lonDeg) * mLon;
  const Y = (p: number[]): number => (p[1] - latDeg) * 110_540;
  const d2 = (a: number[], b: number[]): number => Math.hypot(X(a) - X(b), Y(a) - Y(b));
  // 가장 가까운 선분
  let best: { road: (typeof roads)[number]; i: number; t: number; d: number } | null = null;
  for (const road of roads) {
    for (let i = 1; i < road.path.length; i += 1) {
      const ax = X(road.path[i - 1]), ay = Y(road.path[i - 1]), bx = X(road.path[i]), by = Y(road.path[i]);
      const ll = (bx - ax) ** 2 + (by - ay) ** 2;
      const t = ll ? Math.max(0, Math.min(1, (-ax * (bx - ax) - ay * (by - ay)) / ll)) : 0;
      const d = Math.hypot(ax + (bx - ax) * t, ay + (by - ay) * t);
      if (!best || d < best.d) best = { road, i, t, d };
    }
  }
  if (!best || best.d > 60) return null;
  const { road, i, t } = best;
  const start = [road.path[i - 1][0] + (road.path[i][0] - road.path[i - 1][0]) * t, road.path[i - 1][1] + (road.path[i][1] - road.path[i - 1][1]) * t];
  const used = new Set<number[][]>([road.path]);
  /** start 에서 한쪽으로 want m 만큼 따라간 점들 */
  const walk = (first: number[][], want: number): number[][] => {
    const out: number[][] = [];
    let rest = first;
    let at = start;
    let left = want;
    for (;;) {
      for (const p of rest) {
        const seg = d2(at, p);
        if (seg >= left) {
          const k = seg ? left / seg : 0;
          out.push([at[0] + (p[0] - at[0]) * k, at[1] + (p[1] - at[1]) * k]);
          return out;
        }
        out.push(p);
        left -= seg;
        at = p;
      }
      // 같은 이름으로 이어지는 다음 구간
      let next: number[][] | null = null;
      for (const other of roads) {
        if (other.name !== road.name || used.has(other.path)) continue;
        if (d2(other.path[0], at) < 30) next = other.path.slice(1);
        else if (d2(other.path[other.path.length - 1], at) < 30) next = other.path.slice(0, -1).reverse();
        if (next) { used.add(other.path); break; }
      }
      if (!next) return out;
      rest = next;
    }
  };
  const back = walk(road.path.slice(0, i).reverse(), len / 2).reverse();
  const fwd = walk(road.path.slice(i), len / 2);
  const pts = [...back, start, ...fwd];
  let total = 0;
  for (let k = 1; k < pts.length; k += 1) total += d2(pts[k - 1], pts[k]);
  return { name: road.name, widthM: road.widthM, lengthM: Math.round(total), line: pts.flatMap((p) => [Number(p[0].toFixed(7)), Number(p[1].toFixed(7))]) };
}
