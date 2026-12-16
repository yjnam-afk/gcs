/**
 * 군집 정찰 임무 배정. 같은 경로를 여러 대에 그대로 올리는 대신, 한 구역을 기체 수만큼 나눠 맡긴다.
 *  - 격자 수색: 구역을 줄 방향과 나란한 띠로 나누고, 빠른 기체에 줄을 더 준다 (끝나는 시각을 맞춘다).
 *  - 선회 감시: 같은 원 위에 기체를 고르게 벌려 놓는다 (늘 여러 방향에서 본다).
 *  - 경계 순찰: 구역 둘레 위에 기체를 같은 거리로 벌려 놓는다 (어느 변이든 비는 시간이 짧다).
 *  - 확대 수색: 중심을 둘러싼 사각 고리를 안쪽·바깥쪽 띠로 나눠 맡긴다 (길이가 속도에 비례하게).
 *  - 누가 어느 띠·어느 자리를 맡을지는 동선으로 정한다: 가장 늦게 끝나는 기체의 시간이 가장 짧아지는 배정.
 *    같은 값이면 오가는 거리의 합이 짧은 쪽 (서로의 길을 가로지르지 않는 쪽이 된다).
 *  - 띠마다 들어가는 모서리도 그 기체에서 가까운 쪽으로 고른다.
 *  - 기체마다 높이를 한 층씩 벌린다 (오가는 길이 다른 기체의 구역 위를 지나도 부딪히지 않게).
 * 여기는 계산만 한다. 지면 높이를 붙이고 임무로 만드는 일은 recon.ts 가 한다.
 */
import { distanceM, offsetM, toLocalM } from '../core/geo';
import type { GeoPoint, HomePosition, Mission } from '../core/types';
import type { TerrainSampler } from './plan';
import { isLoopKind, overshootForM, perimeterCorners, RECON_LABEL, ringsPath, spiralRings, swathSpacingM, withTerrainAlt, type GridSearchOptions, type ReconKind } from './recon';

/** 기체마다 벌리는 높이 */
export const SWARM_ALT_STEP_M = 8;
/** 높이 층 수. 이웃한 구역끼리만 높이가 달라지면 되므로 3층을 돌려 쓴다 (30대라도 맨 위 층이 +16 m: 층을 대수만큼 쌓으면 고도 제한을 넘는다) */
export const SWARM_LAYERS = 3;
/** 모든 배정을 다 따져 보는 대수의 한계 (7대 = 5040가지). 넘으면 자리 순서대로 맡긴다 */
const EXHAUSTIVE_MAX = 7;

export interface SwarmMember {
  sysId: number;
  /** 지금 위치 (땅에 있으면 이륙 지점) */
  position: GeoPoint;
  cruiseMs: number;
}

export interface SwarmShare {
  sysId: number;
  /** 맡은 몫의 이름 (예: "2구역 (서쪽에서 2번째)") */
  label: string;
  /** 경로점 (지면 높이를 붙이기 전) */
  points: GeoPoint[];
  /** 높이 층 (0 부터). 지면 위 높이에 층 × SWARM_ALT_STEP_M 을 더한다 */
  layer: number;
  /** 지금 위치 → 경로 → 지금 위치의 길이 */
  lengthM: number;
  /** 그 길이를 순항 속도로 나는 시간 (초) */
  timeS: number;
}

function routeM(from: GeoPoint, points: readonly GeoPoint[]): number {
  let total = 0;
  let prev = from;
  for (const p of points) {
    total += distanceM(prev, p);
    prev = p;
  }
  return total + distanceM(prev, from);
}

/** 0..n-1 의 모든 순서 */
function permutations(n: number): number[][] {
  const out: number[][] = [];
  const cur: number[] = [];
  const used = new Array<boolean>(n).fill(false);
  const walk = (): void => {
    if (cur.length === n) {
      out.push([...cur]);
      return;
    }
    for (let i = 0; i < n; i += 1) {
      if (used[i]) continue;
      used[i] = true;
      cur.push(i);
      walk();
      cur.pop();
      used[i] = false;
    }
  };
  walk();
  return out;
}

/** 줄 total 개를 무게에 비례해 나눈다. 누구나 1줄 이상, 합은 total */
export function splitLines(total: number, weights: readonly number[]): number[] {
  const n = weights.length;
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const spare = total - n; // 한 줄씩 먼저 준 뒤 남는 줄
  const exact = weights.map((w) => (spare * w) / sum);
  const counts = exact.map((e) => 1 + Math.floor(e));
  let left = total - counts.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, frac: e - Math.floor(e) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; left > 0; k += 1, left -= 1) counts[order[k % n].i] += 1;
  return counts;
}

interface Candidate {
  shares: SwarmShare[];
  makespanS: number;
  totalM: number;
}

function better(a: Candidate, b: Candidate | null): boolean {
  if (!b) return true;
  if (Math.abs(a.makespanS - b.makespanS) > 0.5) return a.makespanS < b.makespanS;
  return a.totalM < b.totalM;
}

/** 따져 볼 배정 순서들: 대수가 적으면 전부, 많으면 구역을 가로지르는 방향으로 선 순서 하나 */
function orders(members: readonly SwarmMember[], along: (p: GeoPoint) => number): number[][] {
  if (members.length <= EXHAUSTIVE_MAX) return permutations(members.length);
  return [members.map((_, i) => i).sort((a, b) => along(members[a].position) - along(members[b].position))];
}

/**
 * 격자 수색 구역을 기체 수만큼 띠로 나눠 맡긴다.
 * 돌려주는 순서는 members 와 같다.
 */
export function planSwarmGrid(center: GeoPoint, options: GridSearchOptions, members: readonly SwarmMember[]): SwarmShare[] {
  const n = members.length;
  if (!n) return [];
  const spacing = options.spacingM ?? swathSpacingM(options.heightM);
  const alongNorth = options.lengthM >= options.widthM; // 줄이 남북으로 놓이는가 (긴 쪽을 따른다)
  const lineLen = alongNorth ? options.lengthM : options.widthM;
  const across = alongNorth ? options.widthM : options.lengthM;
  const lines = Math.max(2, n, Math.floor(across / spacing) + 1);
  const step = across / (lines - 1);
  const at = (alongM: number, acrossM: number): GeoPoint => (alongNorth ? offsetM(center, alongM, acrossM) : offsetM(center, acrossM, alongM));
  const acrossOf = (p: GeoPoint): number => {
    const l = toLocalM(center, p);
    return alongNorth ? l.eastM : l.northM;
  };
  const sideName = alongNorth ? '서쪽' : '남쪽';

  /** first 번째 줄부터 count 줄을 훑는 길. 그 기체에서 가까운 모서리로 들어간다 */
  const sweep = (first: number, count: number, from: GeoPoint): GeoPoint[] => {
    let best: GeoPoint[] = [];
    let bestM = Infinity;
    for (const reverseLines of [false, true]) {
      for (const startFar of [false, true]) {
        const pts: GeoPoint[] = [];
        for (let k = 0; k < count; k += 1) {
          const line = reverseLines ? first + count - 1 - k : first + k;
          const offset = -across / 2 + line * step;
          const forward = (k % 2 === 0) !== startFar;
          const ends = forward ? [-lineLen / 2, lineLen / 2] : [lineLen / 2, -lineLen / 2];
          for (const a of ends) pts.push(at(a, offset));
        }
        const m = routeM(from, pts);
        if (m < bestM) {
          bestM = m;
          best = pts;
        }
      }
    }
    return best;
  };

  let chosen: Candidate | null = null;
  for (const order of orders(members, acrossOf)) {
    // order[k] = k 번째 띠를 맡는 기체
    const counts = splitLines(lines, order.map((i) => members[i].cruiseMs));
    const shares = new Array<SwarmShare>(n);
    let first = 0;
    let makespanS = 0;
    let totalM = 0;
    order.forEach((memberIndex, strip) => {
      const m = members[memberIndex];
      const points = sweep(first, counts[strip], m.position);
      const lengthM = routeM(m.position, points);
      const timeS = lengthM / Math.max(0.1, m.cruiseMs);
      shares[memberIndex] = {
        sysId: m.sysId,
        label: n === 1 ? '전체 구역' : `${strip + 1}구역 (${sideName}에서 ${strip + 1}번째, ${counts[strip]}줄)`,
        points, layer: strip % SWARM_LAYERS, lengthM, timeS,
      };
      first += counts[strip];
      makespanS = Math.max(makespanS, timeS);
      totalM += lengthM;
    });
    const candidate = { shares, makespanS, totalM };
    if (better(candidate, chosen)) chosen = candidate;
  }
  return chosen ? chosen.shares : [];
}

/**
 * 선회 감시: 같은 원 위에 기체를 고르게 벌려 놓는다. 각자 자기 자리에서 들어가 한 바퀴를 돈다.
 * 돌려주는 순서는 members 와 같다.
 */
export function planSwarmOrbit(center: GeoPoint, radiusM: number, members: readonly SwarmMember[], pointCount = 12): SwarmShare[] {
  const n = members.length;
  if (!n) return [];
  // 첫 자리는 기체들이 모여 있는 쪽을 향하게 (모두가 멀리 돌아 들어가지 않게)
  const mean = members.reduce((acc, m) => {
    const l = toLocalM(center, m.position);
    return { northM: acc.northM + l.northM / n, eastM: acc.eastM + l.eastM / n };
  }, { northM: 0, eastM: 0 });
  const base = Math.hypot(mean.northM, mean.eastM) < 1 ? 0 : Math.atan2(mean.eastM, mean.northM);
  const ring = (slot: number): GeoPoint[] => {
    const start = base + (slot / n) * Math.PI * 2;
    const pts: GeoPoint[] = [];
    for (let i = 0; i <= pointCount; i += 1) {
      const a = start + (i / pointCount) * Math.PI * 2;
      pts.push(offsetM(center, radiusM * Math.cos(a), radiusM * Math.sin(a)));
    }
    return pts; // 마지막 점 = 첫 점 (원을 닫는다)
  };
  const rings = Array.from({ length: n }, (_, slot) => ring(slot));
  return assignSlots(center, rings, members, (slot) => (n === 1 ? '원 전체' : `${slot + 1}번 자리 (${Math.round(360 / n)}° 간격)`));
}

/** 닫힌 길 n 개(자리)를 기체에 맡긴다: 가장 늦게 끝나는 기체의 시간이 가장 짧은 배정 */
function assignSlots(center: GeoPoint, rings: GeoPoint[][], members: readonly SwarmMember[], label: (slot: number) => string): SwarmShare[] {
  const n = members.length;
  const bearingOf = (p: GeoPoint): number => {
    const l = toLocalM(center, p);
    return Math.atan2(l.eastM, l.northM);
  };
  let chosen: Candidate | null = null;
  for (const order of orders(members, bearingOf)) {
    const shares = new Array<SwarmShare>(n);
    let makespanS = 0;
    let totalM = 0;
    order.forEach((memberIndex, slot) => {
      const m = members[memberIndex];
      const lengthM = routeM(m.position, rings[slot]);
      const timeS = lengthM / Math.max(0.1, m.cruiseMs);
      shares[memberIndex] = { sysId: m.sysId, label: label(slot), // 같은 둘레를 함께 도므로 앞뒤 기체와 층이 달라야 한다. 마지막 기체는 첫 기체와도 이웃이다
        points: rings[slot], layer: slot === rings.length - 1 && slot > 0 && slot % SWARM_LAYERS === 0 ? 1 : slot % SWARM_LAYERS, lengthM, timeS };
      makespanS = Math.max(makespanS, timeS);
      totalM += lengthM;
    });
    const candidate = { shares, makespanS, totalM };
    if (better(candidate, chosen)) chosen = candidate;
  }
  return chosen ? chosen.shares : [];
}

/**
 * 경계 순찰: 구역 둘레 위에 기체를 같은 거리로 벌려 놓는다. 각자 자기 자리에서 들어가 같은 방향으로 한 바퀴를 돈다.
 * 돌려주는 순서는 members 와 같다.
 */
export function planSwarmPerimeter(center: GeoPoint, widthM: number, lengthM: number, members: readonly SwarmMember[]): SwarmShare[] {
  const n = members.length;
  if (!n) return [];
  const corners = perimeterCorners(center, widthM, lengthM);
  // 첫 자리는 기체들이 모여 있는 쪽에서 가까운 모서리
  const mean = members.reduce((acc, m) => ({ latDeg: acc.latDeg + m.position.latDeg / n, lonDeg: acc.lonDeg + m.position.lonDeg / n }), { latDeg: 0, lonDeg: 0 });
  let first = 0;
  corners.forEach((c, i) => { if (distanceM(mean, c) < distanceM(mean, corners[first])) first = i; });
  const loop = [0, 1, 2, 3].map((k) => corners[(first + k) % 4]);
  const sides = loop.map((c, i) => distanceM(c, loop[(i + 1) % 4]));
  const total = sides.reduce((x, y) => x + y, 0);
  /** 둘레를 따라 startM 만큼 간 곳에서 시작해 한 바퀴 */
  const ring = (startM: number): GeoPoint[] => {
    let side = 0;
    let left = startM;
    while (side < 3 && left >= sides[side]) { left -= sides[side]; side += 1; }
    const a = loop[side];
    const b = loop[(side + 1) % 4];
    const t = sides[side] > 0 ? left / sides[side] : 0;
    const start: GeoPoint = { latDeg: a.latDeg + (b.latDeg - a.latDeg) * t, lonDeg: a.lonDeg + (b.lonDeg - a.lonDeg) * t };
    const pts: GeoPoint[] = [start];
    for (let k = 1; k <= 4; k += 1) {
      const c = loop[(side + k) % 4];
      if (distanceM(pts[pts.length - 1], c) > 0.5) pts.push(c);
    }
    if (distanceM(pts[pts.length - 1], start) > 0.5) pts.push(start);
    return pts;
  };
  const rings = Array.from({ length: n }, (_, slot) => ring((slot / n) * total));
  return assignSlots(center, rings, members, (slot) => (n === 1 ? '둘레 전체' : `${slot + 1}번 자리 (둘레 ${Math.round(total / n)} m 간격)`));
}

/**
 * 확대 수색: 중심을 둘러싼 사각 고리를 안쪽부터 띠로 묶어 맡긴다. 띠의 길이가 기체 속도에 비례하게 나눈다.
 * 돌려주는 순서는 members 와 같다.
 */
export function planSwarmSpiral(center: GeoPoint, sizeM: number, heightM: number, members: readonly SwarmMember[], spacingM?: number): SwarmShare[] {
  const n = members.length;
  if (!n) return [];
  const { rings, stepM } = spiralRings(sizeM, spacingM ?? swathSpacingM(heightM), n);
  /** 띠 first..last 를 도는 길. 그 기체에서 가까운 모서리로 들어간다 (가장 안쪽 띠는 중심점부터) */
  const band = (first: number, last: number, from: GeoPoint): GeoPoint[] => {
    let best: GeoPoint[] = [];
    let bestM = Infinity;
    for (let corner = 0; corner < 4; corner += 1) {
      const pts = ringsPath(center, stepM, first === 1 ? 0 : first, last, corner);
      const m = routeM(from, pts);
      if (m < bestM) { bestM = m; best = pts; }
    }
    return best;
  };
  let chosen: Candidate | null = null;
  for (const order of orders(members, (p) => distanceM(center, p))) {
    // order[k] = 안쪽에서 k 번째 띠를 맡는 기체. 고리 i 의 길이는 i 에 비례하므로 길이 합이 속도에 비례하게 자른다
    const weights = order.map((i) => members[i].cruiseMs);
    const weightSum = weights.reduce((x, y) => x + y, 0) || 1;
    const lengthAll = (rings * (rings + 1)) / 2;
    const shares = new Array<SwarmShare>(n);
    let first = 1;
    let doneWeight = 0;
    let makespanS = 0;
    let totalM = 0;
    order.forEach((memberIndex, k) => {
      doneWeight += weights[k];
      const target = (lengthAll * doneWeight) / weightSum; // 이 띠까지 끝났을 때의 누적 길이(고리 번호의 합)
      let last = first;
      while (last < rings - (n - 1 - k) && ((last + 1) * (last + 2)) / 2 <= target + 1e-9) last += 1;
      if (k === n - 1) last = rings;
      const m = members[memberIndex];
      const points = band(first, last, m.position);
      const lengthM = routeM(m.position, points);
      const timeS = lengthM / Math.max(0.1, m.cruiseMs);
      const where = k === 0 ? '가장 안쪽' : k === n - 1 ? '가장 바깥쪽' : `안에서 ${k + 1}번째`;
      shares[memberIndex] = {
        sysId: m.sysId,
        label: n === 1 ? '전체 구역' : `${k + 1}띠 (${where}, 고리 ${last - first + 1}개)`,
        points, layer: k % SWARM_LAYERS, lengthM, timeS,
      };
      first = last + 1;
      makespanS = Math.max(makespanS, timeS);
      totalM += lengthM;
    });
    const candidate = { shares, makespanS, totalM };
    if (better(candidate, chosen)) chosen = candidate;
  }
  return chosen ? chosen.shares : [];
}

export interface SwarmMissionOptions {
  kind: ReconKind;
  /** 지면 위 높이 (가장 낮은 층) */
  heightM: number;
  /** 도는 횟수. 0 이면 멈출 때까지 (선회 감시·경계 순찰에서만 쓴다) */
  laps: number;
  /** 순항 속도. 빠른 기체가 방향을 바꾸며 밀려 나가는 곳까지 장애물로 본다 */
  cruiseMs?: number;
}

/** 선회를 여러 바퀴 돌 때의 전체 길이·시간으로 고친 몫 (planSwarmOrbit 은 한 바퀴로 계산한다). 0 = 계속이면 한 바퀴 값 그대로 */
export function withLaps(share: SwarmShare, laps: number, cruiseMs: number): SwarmShare {
  if (laps <= 1) return share;
  let lapM = 0;
  for (let i = 1; i < share.points.length; i += 1) lapM += distanceM(share.points[i - 1], share.points[i]);
  const lengthM = share.lengthM + lapM * (laps - 1);
  return { ...share, lengthM, timeS: lengthM / Math.max(0.1, cruiseMs) };
}

/** 맡은 몫을 그 기체의 임무로 만든다: 이륙 → 경로점(지형 추종, 층만큼 높게) → 복귀 */
export async function buildSwarmMission(home: HomePosition, share: SwarmShare, options: SwarmMissionOptions, sampleTerrain: TerrainSampler): Promise<Mission> {
  const heightM = options.heightM + share.layer * SWARM_ALT_STEP_M;
  // 층은 지형·장애물로 정한 고도 위에 더한다 (이륙·이동 구간에서도 기체끼리 층이 유지된다)
  const loop = isLoopKind(options.kind);
  const forever = loop && options.laps === 0;
  // 돌아오는 길도 자기 층을 지킨다: 이륙 지점 위까지 층 높이로 와서 내려온다.
  // (복귀 명령만 두면 기체마다 정해진 복귀 고도로 내려가며 모여, 층이 사라지고 서로 가까워진다)
  const points = forever ? share.points : [...share.points, { latDeg: home.latDeg, lonDeg: home.lonDeg }];
  const items = await withTerrainAlt(home, points, options.heightM, sampleTerrain, share.layer * SWARM_ALT_STEP_M, overshootForM(options.cruiseMs ?? 0), {
    repeatFrom: loop && options.laps !== 1 ? share.points.length - 1 : undefined,
  });
  if (loop && options.laps !== 1) {
    // 2번 항목(닫힌 길의 첫 점)으로 돌아가 반복한다. 돌아오는 지점보다 앞에 둔다
    const jump = { kind: 'JUMP' as const, latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 2, repeat: forever ? -1 : options.laps - 1 };
    if (forever) items.push(jump);
    else items.splice(items.length - 1, 0, jump);
  }
  if (!forever) items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
  const what = RECON_LABEL[options.kind];
  return {
    createdAtMs: Date.now(),
    name: `군집 정찰 · ${what} · ${share.label} (높이 ${heightM} m, 약 ${(share.lengthM / 1000).toFixed(1)} km · ${Math.max(1, Math.round(share.timeS / 60))}분)`,
    items,
  };
}
