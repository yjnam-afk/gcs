/**
 * 정찰 임무 자동 생성. 지도에서 고른 지점을 중심으로
 *  - 격자 수색: 구역을 빠짐없이 훑는 지그재그 경로 (카메라가 보는 폭에 맞춰 줄 간격을 정한다)
 *  - 선회 감시: 한 지점을 둘러 도는 원 경로
 *  - 경계 순찰: 구역의 둘레(사각형)를 따라 도는 경로
 *  - 확대 수색: 고른 지점에서 시작해 바깥으로 넓혀 가는 사각 경로 (마지막으로 본 곳 주변을 찾을 때)
 * 를 만든다. 고도는 8자 경로와 같이 지점마다 지면 높이에 맞춰 올린다(지형 추종).
 * 만든 경로는 작성 중인 임무가 되어, 올리기 전 지형·건물·공역 점검을 그대로 거친다.
 */
import { distanceM, offsetM } from '../core/geo';
import type { GeoPoint, HomePosition, Mission, MissionItem } from '../core/types';
import { detour } from './detour';
import { MIN_CLEARANCE_M, type TerrainSampler } from './plan';

/** 정찰 방식 */
export type ReconKind = 'grid' | 'orbit' | 'perimeter' | 'spiral';
export const RECON_LABEL: Record<ReconKind, string> = { grid: '격자 수색', orbit: '선회 감시', perimeter: '경계 순찰', spiral: '확대 수색' };
/** 같은 길을 되풀이해 도는 방식인가 (횟수를 쓴다) */
export const isLoopKind = (kind: ReconKind): boolean => kind === 'orbit' || kind === 'perimeter';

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

/** 구역 둘레의 네 모서리 (남서 → 남동 → 북동 → 북서) */
export function perimeterCorners(center: GeoPoint, widthM: number, lengthM: number): GeoPoint[] {
  const n = lengthM / 2;
  const e = widthM / 2;
  return [offsetM(center, -n, -e), offsetM(center, -n, e), offsetM(center, n, e), offsetM(center, n, -e)];
}

/** 확대 수색에서 중심을 둘러싼 사각 고리의 수와 고리 사이 간격. 고리는 최소 minRings 개 */
export function spiralRings(sizeM: number, spacingM: number, minRings = 1): { rings: number; stepM: number } {
  const rings = Math.max(1, minRings, Math.floor(sizeM / 2 / spacingM));
  return { rings, stepM: sizeM / 2 / rings };
}

/**
 * 사각 고리 first..last 를 안쪽부터 차례로 도는 길. 고리마다 corner 번 모서리에서 시작해 한 바퀴 돌고 다음 고리로 나간다.
 * first 가 0 이면 중심점에서 시작한다.
 */
export function ringsPath(center: GeoPoint, stepM: number, first: number, last: number, corner = 0): GeoPoint[] {
  const points: GeoPoint[] = [];
  for (let i = first; i <= last; i += 1) {
    if (i === 0) {
      points.push({ latDeg: center.latDeg, lonDeg: center.lonDeg });
      continue;
    }
    const c = perimeterCorners(center, 2 * i * stepM, 2 * i * stepM);
    for (let k = 0; k <= 4; k += 1) points.push(c[(corner + k) % 4]);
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

/** 이 안에서 길을 낸다: 이륙 지점 기준 높이 상한과 들어가면 안 되는 곳. 상한보다 높은 건물은 옆으로 돌아간다 */
export interface RouteLimits {
  capM: number;
  closed?: (p: GeoPoint) => boolean;
  /** 이 높이(이륙 지점 기준 m)보다 높은 것은 넘지 않고 돌아간다. 없으면 높이 상한까지는 넘어간다 */
  avoidAboveM?: number;
  /** 막힌 곳에서 옆으로 두는 거리 (기본 15 m) */
  marginM?: number;
  /** 경로를 만들고 나면 적힌다: 돌아가게 바꾸었는지, 넘을 수 없는 건물 위라 뺀 점이 몇 개인지 */
  detoured?: { dropped: number };
}

/** 구간 사이의 지형·건물을 넘을 때 두는 여유 (점검 기준 15 m 보다 조금 넉넉하게) */
export const RECON_CLEARANCE_M = MIN_CLEARANCE_M + 5;
const LEG_STEP_M = 10;

/**
 * 경로점마다 고도를 정한다.
 *  - 그 지점의 지면 위로 heightM (지형 추종)
 *  - 앞뒤 구간에 솟은 지형·건물이 있으면 그것을 여유 있게 넘는 높이
 * 구간 안에서는 양 끝 고도 사이를 곧게 오르내리므로, 양 끝을 모두 구간 최고점보다 높게 잡으면 걸리지 않는다.
 * extraM 은 그렇게 정한 고도 전체(이륙 포함)에 마지막에 더한다: 군집에서 기체마다 층을 벌릴 때 쓴다.
 * (장애물을 넘는 높이가 층 높이를 덮어써 여러 대가 같은 고도로 나는 일이 없게)
 * overshootM 은 방향을 바꾸는 지점을 지나쳐 밀려 나가는 거리 (빠른 기체일수록 크다). 그만큼 구간을 곧게 늘인 곳의
 * 지형·건물도 그 지점 앞뒤 구간의 장애물로 친다.
 * end.returns 는 마지막 지점에서 이륙 지점으로 곧장 복귀하는 임무, end.repeatFrom 은 그 번호(0부터)의 지점에서
 * 두 번째 지점으로 되돌아가 반복하는 임무. 복귀하는 길과 되돌아가는 길의 장애물도 그 지점의 고도에 넣는다.
 */
export async function withTerrainAlt(
  home: HomePosition, points: GeoPoint[], heightM: number, sampleTerrain: TerrainSampler,
  extraM = 0, overshootM = 0, end: { returns?: boolean; repeatFrom?: number; limits?: RouteLimits } = {},
): Promise<MissionItem[]> {
  const capM = end.limits?.capM ?? Number.POSITIVE_INFINITY;
  if (end.limits && end.returns) {
    const r = await detour([home, ...points, home], sampleTerrain, { topMslM: home.altMslM + Math.min(capM, end.limits.avoidAboveM ?? capM) - RECON_CLEARANCE_M, marginM: Math.max(15, overshootM + 5, end.limits.marginM ?? 0), closed: end.limits.closed });
    if (r.changed) { points = r.route.slice(1, -1); end.limits.detoured = { dropped: r.dropped }; }
  }
  const route: GeoPoint[] = end.returns ? [home, ...points, home] : [home, ...points];
  const samples: GeoPoint[] = [];
  const legRange: Array<[number, number]> = [];
  /** 지점 i(경로점 번호, 0부터)를 지나쳐 나가는 곳의 표본 범위 */
  const pastRange: Array<[number, number] | null> = [];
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
  for (let i = 1; i < route.length; i += 1) {
    const a = route[i - 1];
    const b = route[i];
    const legM = distanceM(a, b);
    const next = route[i + 1];
    if (overshootM < LEG_STEP_M || legM < 1 || !next) {
      pastRange.push(null);
      continue;
    }
    const start = samples.length;
    for (let d = LEG_STEP_M; d <= overshootM; d += LEG_STEP_M) {
      const t = 1 + d / legM;
      samples.push({ latDeg: a.latDeg + (b.latDeg - a.latDeg) * t, lonDeg: a.lonDeg + (b.lonDeg - a.lonDeg) * t });
    }
    pastRange.push([start, samples.length]);
  }
  const ground = await sampleTerrain(samples);
  const legMax = legRange.map(([from, to], leg) => {
    let top: number | null = null;
    // 첫 구간의 첫 표본은 기체가 서 있는 이륙 지점 자체라 장애물로 치지 않는다
    for (let k = leg === 0 ? from + 1 : from; k < to; k += 1) {
      const g = ground[k];
      if (g !== null && (top === null || g > top)) top = g;
    }
    return top;
  });
  // 지나쳐 나가는 곳의 최고점은 그 지점 앞 구간과 뒤 구간 모두에 넣는다
  pastRange.forEach((range, i) => {
    if (!range) return;
    let top: number | null = null;
    for (let k = range[0]; k < range[1]; k += 1) {
      const g = ground[k];
      if (g !== null && (top === null || g > top)) top = g;
    }
    if (top === null) return;
    for (const leg of [i, i + 1]) if (leg < legMax.length && (legMax[leg] === null || top > legMax[leg]!)) legMax[leg] = top;
  });
  const over = (top: number | null | undefined): number => (top === null || top === undefined ? 0 : Math.ceil(top + RECON_CLEARANCE_M - home.altMslM));
  const items: MissionItem[] = [{ kind: 'TAKEOFF', latDeg: home.latDeg, lonDeg: home.lonDeg, altRelM: Math.max(heightM, over(legMax[0])) + extraM }];
  points.forEach((p, i) => {
    const own = ground[legRange[i][1] - 1]; // 이 지점의 지면 (구간의 마지막 표본)
    const follow = own === null ? heightM : Math.round(own + heightM - home.altMslM);
    const again = i === end.repeatFrom ? over(legMax[1]) : 0;
    items.push({ kind: 'WAYPOINT', ...p, altRelM: Math.max(Math.min(capM, Math.max(heightM, follow)), over(legMax[i]), over(legMax[i + 1]), again) + extraM });
  });
  return items;
}

/** 순항 속도로 날다 방향을 바꿀 때 밀려 나가는 거리 (기울기 약 30° 로 도는 반지름). 느린 기체는 거의 0 */
export const overshootForM = (cruiseMs: number): number => Math.round((cruiseMs * cruiseMs) / 6);

const summary = (lengthM: number, cruiseMs: number): string =>
  `약 ${(lengthM / 1000).toFixed(1)} km · ${Math.max(1, Math.round(lengthM / cruiseMs / 60))}분`;

export async function buildGridSearch(
  home: HomePosition,
  center: GeoPoint,
  options: GridSearchOptions,
  cruiseMs: number,
  sampleTerrain: TerrainSampler,
  limits?: RouteLimits,
): Promise<Mission> {
  const spacing = options.spacingM ?? swathSpacingM(options.heightM);
  const points = gridSearchPoints(center, { ...options, spacingM: spacing });
  const items = await withTerrainAlt(home, points, options.heightM, sampleTerrain, 0, overshootForM(cruiseMs), { returns: true, limits });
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
  return buildLoop(home, points, options, `선회 감시 반지름 ${options.radiusM} m`, cruiseMs, sampleTerrain);
}

/** 닫힌 길(마지막 점 = 첫 점)을 laps 번 도는 임무. laps 가 0 이면 멈출 때까지 */
async function buildLoop(
  home: HomePosition,
  points: GeoPoint[],
  options: { heightM: number; laps: number },
  what: string,
  cruiseMs: number,
  sampleTerrain: TerrainSampler,
): Promise<Mission> {
  const items = await withTerrainAlt(home, points, options.heightM, sampleTerrain, 0, overshootForM(cruiseMs), {
    returns: options.laps !== 0,
    repeatFrom: options.laps === 1 ? undefined : points.length - 1,
  });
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
    name: `정찰 · ${what} (높이 ${options.heightM} m, ${options.laps === 0 ? `멈출 때까지, 한 바퀴 ${summary(lap, cruiseMs)}` : `${options.laps}바퀴, ${summary(total, cruiseMs)}`})`,
    items,
  };
}

/** 경계 순찰: 구역 둘레를 이륙 지점에서 가까운 모서리부터 돈다 */
export async function buildPerimeter(
  home: HomePosition,
  center: GeoPoint,
  options: { widthM: number; lengthM: number; heightM: number; laps: number },
  cruiseMs: number,
  sampleTerrain: TerrainSampler,
): Promise<Mission> {
  const corners = perimeterCorners(center, options.widthM, options.lengthM);
  let start = 0;
  corners.forEach((c, i) => { if (distanceM(home, c) < distanceM(home, corners[start])) start = i; });
  const points = [0, 1, 2, 3, 4].map((k) => corners[(start + k) % 4]);
  return buildLoop(home, points, options, `경계 순찰 ${options.widthM}×${options.lengthM} m`, cruiseMs, sampleTerrain);
}

/** 확대 수색: 고른 지점에서 시작해 사각 고리를 하나씩 넓혀 간다 */
export async function buildSpiral(
  home: HomePosition,
  center: GeoPoint,
  options: { sizeM: number; heightM: number; spacingM?: number },
  cruiseMs: number,
  sampleTerrain: TerrainSampler,
  limits?: RouteLimits,
): Promise<Mission> {
  const { rings, stepM } = spiralRings(options.sizeM, options.spacingM ?? swathSpacingM(options.heightM));
  const points = ringsPath(center, stepM, 0, rings);
  const items = await withTerrainAlt(home, points, options.heightM, sampleTerrain, 0, overshootForM(cruiseMs), { returns: true, limits });
  items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
  return {
    createdAtMs: Date.now(),
    name: `정찰 · 확대 수색 한 변 ${options.sizeM} m (높이 ${options.heightM} m, 고리 ${rings}개 · 간격 ${Math.round(stepM)} m, ${summary(routeLengthM(home, points), cruiseMs)})`,
    items,
  };
}

// ---------------------------------------------------------------- 도로 정찰

/** 꺾은선을 stepM 간격으로 다시 찍는다 (꺾이는 점은 그대로 둔다). 지형 추종과 장애물 점검이 촘촘해진다 */
export function resamplePath(points: readonly GeoPoint[], stepM: number): GeoPoint[] {
  const out: GeoPoint[] = [];
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (i > 0) {
      const a = points[i - 1];
      const d = distanceM(a, p);
      if (d < 1) continue; // 겹친 점
      const n = Math.floor(d / stepM);
      for (let k = 1; k <= n && (d / (n + 1)) * k < d; k += 1) {
        const t = k / (n + 1);
        out.push({ latDeg: a.latDeg + (p.latDeg - a.latDeg) * t, lonDeg: a.lonDeg + (p.lonDeg - a.lonDeg) * t });
      }
    }
    out.push(p);
  }
  return out;
}

/**
 * 직접 찍은 경로: 찍은 순서 그대로 난다. 점 사이는 60 m 마다 지면·건물 높이를 읽어 높이를 맞춘다. 끝나면 복귀한다.
 */
export async function buildWaypointRoute(
  home: HomePosition,
  picked: GeoPoint[],
  options: { heightM: number },
  cruiseMs: number,
  sampleTerrain: TerrainSampler,
  limits?: RouteLimits,
): Promise<Mission> {
  if (picked.length < 2) throw new Error('점을 두 개 이상 찍으세요');
  const points = resamplePath(picked, 60);
  const items = await withTerrainAlt(home, points, options.heightM, sampleTerrain, 0, overshootForM(cruiseMs), { returns: true, limits });
  items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
  return {
    createdAtMs: Date.now(),
    name: `직접 찍은 경로 · ${picked.length}점 (높이 ${options.heightM} m, ${summary(routeLengthM(home, points), cruiseMs)})`,
    items,
  };
}

/** 짐 내려놓기 (MAV_CMD_NAV_PAYLOAD_PLACE): 그 자리에서 내려가 짐을 놓고 다시 올라온다 */
export const PAYLOAD_PLACE = 94;

/**
 * 수송: 목적지만 받는다. 높은 건물·금지 구역을 돌아가는 길을 내고, 목적지에서 짐을 내려놓고, 같은 길로 돌아온다.
 */
export async function buildDelivery(
  home: HomePosition,
  dest: GeoPoint,
  options: { heightM: number },
  cruiseMs: number,
  sampleTerrain: TerrainSampler,
  limits?: RouteLimits,
): Promise<Mission> {
  if (distanceM(home, dest) < 30) throw new Error('목적지가 이륙 지점과 너무 가깝습니다');
  if (limits?.closed?.(dest)) throw new Error('목적지가 비행 금지 구역 안이거나 지오펜스 밖입니다');
  const out = resamplePath([home, dest], 60).slice(1);
  const back = out.slice(0, -1).reverse();
  const items = await withTerrainAlt(home, [...out, ...back], options.heightM, sampleTerrain, 0, overshootForM(cruiseMs), { returns: true, limits });
  let at = -1;
  let best = 8;
  items.forEach((it, i) => {
    if (it.kind !== 'WAYPOINT') return;
    const d = distanceM(it, dest);
    if (d < best) { best = d; at = i; }
  });
  if (at < 0) throw new Error('목적지가 이 높이로는 갈 수 없는 곳입니다 (더 높은 땅이나 건물 위)');
  const [ground] = await sampleTerrain([dest]);
  const top = items[at].altRelM;
  // 내려갈 수 있는 최대 거리: 목적지 지면(건물이면 옥상)까지 + 여유 3 m. 지면을 모르면 제한 없이 닿을 때까지
  const down = ground === null || ground === undefined ? 0 : Math.max(3, Math.round(home.altMslM + top - ground + 3));
  items.splice(at + 1, 0, {
    kind: 'WAYPOINT', latDeg: dest.latDeg, lonDeg: dest.lonDeg, altRelM: top,
    raw: { command: PAYLOAD_PLACE, frame: 3, params: [down, 0, 0, 0], x: Math.round(dest.latDeg * 1e7), y: Math.round(dest.lonDeg * 1e7), z: top },
  });
  items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
  const oneWayM = routeLengthM(home, items.slice(1, at + 1));
  return {
    createdAtMs: Date.now(),
    name: `수송 · 편도 ${Math.round(oneWayM)} m (높이 ${options.heightM} m, ${summary(oneWayM * 2, cruiseMs)})`,
    items,
  };
}

/**
 * 도로 정찰: 실제 도로 선형(points)을 따라 난다. 이륙 지점에서 가까운 끝부터 들어간다.
 * 왕복이면 끝까지 갔다가 같은 길로 돌아온 뒤 복귀한다.
 */
export async function buildRoadRecon(
  home: HomePosition,
  road: { name: string; points: GeoPoint[] },
  options: { heightM: number; roundTrip: boolean },
  cruiseMs: number,
  sampleTerrain: TerrainSampler,
  limits?: RouteLimits,
): Promise<Mission> {
  let points = resamplePath(road.points, 60);
  if (points.length < 2) throw new Error('도로 선형이 너무 짧습니다');
  if (distanceM(home, points[points.length - 1]) < distanceM(home, points[0])) points = points.reverse();
  if (options.roundTrip) points = [...points, ...points.slice(0, -1).reverse()];
  const items = await withTerrainAlt(home, points, options.heightM, sampleTerrain, 0, overshootForM(cruiseMs), { returns: true, limits });
  items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
  return {
    createdAtMs: Date.now(),
    name: `정찰 · 도로 ${road.name}${options.roundTrip ? ' 왕복' : ''} (높이 ${options.heightM} m, ${summary(routeLengthM(home, points), cruiseMs)})`,
    items,
  };
}
