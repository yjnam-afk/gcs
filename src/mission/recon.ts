/**
 * 정찰 임무 자동 생성. 지도에서 고른 지점을 중심으로
 *  - 격자 수색: 구역을 빠짐없이 훑는 지그재그 경로 (카메라가 보는 폭에 맞춰 줄 간격을 정한다)
 *  - 선회 감시: 한 지점을 둘러 도는 원 경로
 * 를 만든다. 고도는 8자 경로와 같이 지점마다 지면 높이에 맞춰 올린다(지형 추종).
 * 만든 경로는 작성 중인 임무가 되어, 올리기 전 지형·건물·공역 점검을 그대로 거친다.
 */
import { distanceM, offsetM } from '../core/geo';
import type { GeoPoint, HomePosition, Mission, MissionItem } from '../core/types';
import { MIN_CLEARANCE_M, type TerrainSampler } from './plan';

/** 카메라가 땅에서 보는 폭 (아래를 볼 때). 옆 줄과 overlap 만큼 겹치게 줄 간격을 잡는다 */
export function swathSpacingM(heightM: number, fovDeg = 70, overlap = 0.25): number {
  const swath = 2 * heightM * Math.tan(((fovDeg / 2) * Math.PI) / 180);
  return Math.max(15, Math.round(swath * (1 - overlap)));
}

export interface GridSearchOptions {
  /** 수색 구역의 가로(동서)·세로(남북) 길이 */
  widthM: number;
  lengthM: number;
  /** 지면 위로 유지하려는 높이 */
  heightM: number;
  /** 줄 간격. 없으면 카메라가 보는 폭으로 정한다 */
  spacingM?: number;
}

/** 격자 수색 경로점 (지면 높이를 붙이기 전). 줄은 구역의 긴 쪽을 따라 놓아 방향 전환을 줄인다 */
export function gridSearchPoints(center: GeoPoint, options: GridSearchOptions): GeoPoint[] {
  const spacing = options.spacingM ?? swathSpacingM(options.heightM);
  const alongNorth = options.lengthM >= options.widthM; // 줄이 남북으로 놓이는가
  const lineLen = alongNorth ? options.lengthM : options.widthM;
  const across = alongNorth ? options.widthM : options.lengthM;
  const lines = Math.max(2, Math.floor(across / spacing) + 1);
  const step = across / (lines - 1);
  const points: GeoPoint[] = [];
  for (let i = 0; i < lines; i += 1) {
    const offset = -across / 2 + i * step;
    const ends = i % 2 === 0 ? [-lineLen / 2, lineLen / 2] : [lineLen / 2, -lineLen / 2];
    for (const along of ends) {
      points.push(alongNorth ? offsetM(center, along, offset) : offsetM(center, offset, along));
    }
  }
  return points;
}

export interface OrbitOptions {
  radiusM: number;
  heightM: number;
  /** 도는 횟수. 0 이면 멈출 때까지 */
  laps: number;
}

export function orbitPoints(center: GeoPoint, radiusM: number, count = 12): GeoPoint[] {
  const points: GeoPoint[] = [];
  for (let i = 0; i < count; i += 1) {
    const a = (i / count) * Math.PI * 2;
    points.push(offsetM(center, radiusM * Math.cos(a), radiusM * Math.sin(a)));
  }
  return points;
}

/** 경로 길이 (이륙 지점 → 경로점들 → 이륙 지점) */
export function routeLengthM(home: GeoPoint, points: readonly GeoPoint[]): number {
  let total = 0;
  let prev: GeoPoint = home;
  for (const p of points) {
    total += distanceM(prev, p);
    prev = p;
  }
  return total + distanceM(prev, home);
}

/** 구간 사이의 지형·건물을 넘을 때 두는 여유 (점검 기준 15 m 보다 조금 넉넉하게) */
export const RECON_CLEARANCE_M = MIN_CLEARANCE_M + 5;
const LEG_STEP_M = 10;

/**
 * 경로점마다 고도를 정한다.
 *  - 그 지점의 지면 위로 heightM (지형 추종)
 *  - 앞뒤 구간에 솟은 지형·건물이 있으면 그것을 여유 있게 넘는 높이
 * 구간 안에서는 양 끝 고도 사이를 곧게 오르내리므로, 양 끝을 모두 구간 최고점보다 높게 잡으면 걸리지 않는다.
 */
async function withTerrainAlt(home: HomePosition, points: GeoPoint[], heightM: number, sampleTerrain: TerrainSampler): Promise<MissionItem[]> {
  const route: GeoPoint[] = [home, ...points];
  const samples: GeoPoint[] = [];
  const legRange: Array<[number, number]> = [];
  for (let i = 1; i < route.length; i += 1) {
    const a = route[i - 1];
    const b = route[i];
    const n = Math.max(1, Math.ceil(distanceM(a, b) / LEG_STEP_M));
    const start = samples.length;
    for (let k = 0; k <= n; k += 1) {
      const t = k / n;
      samples.push({ latDeg: a.latDeg + (b.latDeg - a.latDeg) * t, lonDeg: a.lonDeg + (b.lonDeg - a.lonDeg) * t });
    }
    legRange.push([start, samples.length]);
  }
  const ground = await sampleTerrain(samples);
  const legMax = legRange.map(([from, to]) => {
    let top: number | null = null;
    for (let k = from; k < to; k += 1) {
      const g = ground[k];
      if (g !== null && (top === null || g > top)) top = g;
    }
    return top;
  });
  const over = (top: number | null | undefined): number => (top === null || top === undefined ? 0 : Math.ceil(top + RECON_CLEARANCE_M - home.altMslM));
  const items: MissionItem[] = [{ kind: 'TAKEOFF', latDeg: home.latDeg, lonDeg: home.lonDeg, altRelM: Math.max(heightM, over(legMax[0])) }];
  points.forEach((p, i) => {
    const own = ground[legRange[i][1] - 1]; // 이 지점의 지면 (구간의 마지막 표본)
    const follow = own === null ? heightM : Math.round(own + heightM - home.altMslM);
    items.push({ kind: 'WAYPOINT', ...p, altRelM: Math.max(heightM, follow, over(legMax[i]), over(legMax[i + 1])) });
  });
  return items;
}

const summary = (lengthM: number, cruiseMs: number): string =>
  `약 ${(lengthM / 1000).toFixed(1)} km · ${Math.max(1, Math.round(lengthM / cruiseMs / 60))}분`;

export async function buildGridSearch(
  home: HomePosition,
  center: GeoPoint,
  options: GridSearchOptions,
  cruiseMs: number,
  sampleTerrain: TerrainSampler,
): Promise<Mission> {
  const spacing = options.spacingM ?? swathSpacingM(options.heightM);
  const points = gridSearchPoints(center, { ...options, spacingM: spacing });
  const items = await withTerrainAlt(home, points, options.heightM, sampleTerrain);
  items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
  return {
    createdAtMs: Date.now(),
    name: `정찰 · 격자 수색 ${options.widthM}×${options.lengthM} m (높이 ${options.heightM} m, 줄 간격 ${spacing} m, ${summary(routeLengthM(home, points), cruiseMs)})`,
    items,
  };
}

export async function buildOrbit(
  home: HomePosition,
  center: GeoPoint,
  options: OrbitOptions,
  cruiseMs: number,
  sampleTerrain: TerrainSampler,
): Promise<Mission> {
  const points = orbitPoints(center, options.radiusM);
  points.push(points[0]); // 원을 닫는다
  const items = await withTerrainAlt(home, points, options.heightM, sampleTerrain);
  const lap = routeLengthM(points[0], points.slice(1));
  if (options.laps === 0) {
    items.push({ kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 2, repeat: -1 });
  } else {
    if (options.laps > 1) items.push({ kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 2, repeat: options.laps - 1 });
    items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
  }
  const total = distanceM(home, points[0]) * 2 + lap * Math.max(1, options.laps);
  return {
    createdAtMs: Date.now(),
    name: `정찰 · 선회 감시 반지름 ${options.radiusM} m (높이 ${options.heightM} m, ${options.laps === 0 ? `멈출 때까지, 한 바퀴 ${summary(lap, cruiseMs)}` : `${options.laps}바퀴, ${summary(total, cruiseMs)}`})`,
    items,
  };
}
