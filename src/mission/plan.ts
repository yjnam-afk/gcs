/**
 * 임무 작성과 올리기 전 점검.
 * 고도는 이륙 지점 기준 상대 고도로 올라가므로, 지형이 솟은 곳에서는 지면과의 여유가 줄어든다.
 * 그래서 올리기 전에 경로를 따라 지면 여유를 계산해 모자라면 막는다.
 */
import { checkPath, nationalBlocking, NATIONAL_LABEL, sampleLeg, type AirspaceConfig, type NationalZone } from '../core/airspace';
import { distanceM, offsetM } from '../core/geo';
import type { GeoPoint, HomePosition, Mission, MissionItem } from '../core/types';

export type TerrainSampler = (points: GeoPoint[]) => Promise<Array<number | null>>;

export const MIN_CLEARANCE_M = 15;

export interface FigureEightOptions {
  /** 한쪽 고리의 반지름 */
  radiusM: number;
  /** 지면 위로 유지하려는 높이 */
  heightM: number;
  /** true 면 마지막에서 첫 경로점으로 되돌아가 계속 돈다 */
  loop: boolean;
}

/** 이륙 지점을 가운데 둔 8자 경로. 각 경로점 고도는 그 지점의 지면 높이에 맞춰 올린다(지형 추종) */
export async function buildFigureEight(
  home: HomePosition,
  options: FigureEightOptions,
  sampleTerrain: TerrainSampler,
): Promise<Mission> {
  const { radiusM: r, heightM } = options;
  const points: GeoPoint[] = [];
  const perLoop = 8;
  // 동쪽 고리(시계 방향) → 서쪽 고리(반시계 방향). 두 고리는 이륙 지점에서 만난다
  for (let i = 1; i <= perLoop; i++) {
    const a = Math.PI - (i / perLoop) * Math.PI * 2;
    points.push(offsetM(home, r * Math.sin(a), r + r * Math.cos(a)));
  }
  for (let i = 1; i <= perLoop; i++) {
    const a = (i / perLoop) * Math.PI * 2;
    points.push(offsetM(home, r * Math.sin(a), -r + r * Math.cos(a)));
  }
  const ground = await sampleTerrain(points);
  const items: MissionItem[] = [{ kind: 'TAKEOFF', latDeg: home.latDeg, lonDeg: home.lonDeg, altRelM: heightM }];
  points.forEach((p, i) => {
    const g = ground[i];
    const altRelM = g === null ? heightM : Math.max(heightM, Math.round(g + heightM - home.altMslM));
    items.push({ kind: 'WAYPOINT', ...p, altRelM });
  });
  if (options.loop) items.push({ kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 1, repeat: -1 });
  else items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
  return { createdAtMs: Date.now(), name: `8자 경로 (반지름 ${r} m, 높이 ${heightM} m)`, items };
}

/**
 * 두 지점 사이를 같은 높이로 곧게 날 때, 지면 여유를 지키려면 필요한 최소 상대 고도.
 * 한 곳이라도 지면 높이를 읽지 못하면 null (모르는 곳에 건물이 있을 수 있다)
 */
export async function requiredAltForLeg(
  from: GeoPoint,
  to: GeoPoint,
  home: HomePosition,
  sampleTerrain: TerrainSampler,
): Promise<number | null> {
  const n = Math.max(2, Math.ceil(distanceM(from, to) / 8));
  const points: GeoPoint[] = [];
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    points.push({ latDeg: from.latDeg + (to.latDeg - from.latDeg) * t, lonDeg: from.lonDeg + (to.lonDeg - from.lonDeg) * t });
  }
  const ground = await sampleTerrain(points);
  let highest = -Infinity;
  for (const g of ground) {
    if (g === null) return null;
    highest = Math.max(highest, g);
  }
  return Math.ceil(highest + MIN_CLEARANCE_M - home.altMslM);
}

export interface MissionCheck {
  ok: boolean;
  /** 올리기를 막는 문제 */
  problems: string[];
  /** 참고 사항 */
  notes: string[];
  totalDistanceM: number;
  /** 경로 전체에서 가장 작은 지면 여유. 지형을 모르면 null */
  minClearanceM: number | null;
}

/** 위치를 가진 항목만 (JUMP·RTL 은 좌표가 없다) */
export function missionPath(mission: Mission): MissionItem[] {
  return mission.items.filter((it) => it.kind === 'TAKEOFF' || it.kind === 'WAYPOINT' || it.kind === 'LAND');
}

interface Leg {
  a: MissionItem;
  b: MissionItem;
  where: string;
}

/**
 * 실제로 날게 되는 구간들: 이륙 지점 → 항목들 → (되돌아가기·복귀).
 * 이륙 항목은 적힌 자리가 아니라 기체가 있는 이륙 지점에서 곧게 올라간다. 복귀는 지금 높이와 기체의 복귀 높이(RTL_ALT) 중 높은 쪽으로 난다.
 */
export function flightLegs(mission: Mission, home: HomePosition | null, rtlAltM: number | null = null): Leg[] {
  const legs: Leg[] = [];
  const at = (altRelM: number): MissionItem => ({ kind: 'WAYPOINT', latDeg: home!.latDeg, lonDeg: home!.lonDeg, altRelM });
  let last: { item: MissionItem; name: string } | null = null;
  const go = (item: MissionItem, name: string): void => {
    if (last) legs.push({ a: last.item, b: item, where: `${last.name}→${name} 구간` });
    else if (home && item.kind !== 'TAKEOFF') legs.push({ a: at(item.altRelM), b: item, where: `이륙 지점→${name} 구간` });
    last = { item, name };
  };
  mission.items.forEach((it, i) => {
    const name = `항목 ${i + 1}`;
    if (it.kind === 'TAKEOFF') go(home ? { ...it, latDeg: home.latDeg, lonDeg: home.lonDeg } : it, name);
    else if (it.kind === 'WAYPOINT' || it.kind === 'LAND') go(it.kind === 'LAND' && last ? { ...it, altRelM: (last as { item: MissionItem }).item.altRelM } : it, name);
    else if (it.kind === 'RTL' && home && last) go(at(Math.max((last as { item: MissionItem }).item.altRelM, rtlAltM ?? 0)), '이륙 지점(복귀)');
    else if (it.kind === 'JUMP' && last && it.jumpTo !== undefined) {
      const to = mission.items[it.jumpTo];
      if (to && (to.kind === 'WAYPOINT' || to.kind === 'LAND')) legs.push({ a: (last as { item: MissionItem }).item, b: to, where: `${(last as { name: string }).name}→항목 ${it.jumpTo + 1} 되돌아가는 구간` });
    }
  });
  return legs;
}

export async function checkMission(
  mission: Mission,
  home: HomePosition | null,
  sampleTerrain: TerrainSampler,
  terrainKnown: boolean,
  airspace?: AirspaceConfig, national?: NationalZone[],
  rtlAltM: number | null = null,
): Promise<MissionCheck> {
  const problems: string[] = [];
  const notes: string[] = [];
  const path = missionPath(mission);
  if (!home) problems.push('이륙 지점(홈)을 아직 받지 못함. GPS 고정 후 다시 시도');
  if (path.length < 2) problems.push('경로점이 2개 이상 필요');
  mission.items.forEach((it, i) => {
    if (it.kind === 'WAYPOINT' && it.altRelM < 5) problems.push(`항목 ${i + 1}: 고도 ${it.altRelM} m 는 너무 낮음`);
    if (it.kind === 'JUMP' && (it.jumpTo === undefined || it.jumpTo < 0 || it.jumpTo >= i))
      problems.push(`항목 ${i + 1}: 되돌아갈 항목 번호가 잘못됨`);
  });

  const legs = flightLegs(mission, home, rtlAltM);
  const total = legs.reduce((sum, { a, b }) => sum + distanceM(a, b), 0);
  if (mission.items.some((it) => it.kind === 'OTHER')) notes.push('다른 프로그램이 넣은 항목(카메라·속도 등)이 있음. 그대로 올라가지만 여기서 점검하지는 않음');
  if (home && path.length && distanceM(home, path[0]) > 500)
    problems.push(`첫 항목이 이륙 지점에서 ${Math.round(distanceM(home, path[0]))} m 떨어져 있음. 다른 장소의 임무일 수 있음`);

  let minClearanceM: number | null = null;
  if (home && path.length >= 2 && !problems.length) {
    // 구간마다 10 m 간격으로 지면·건물 높이를 재서 직선 비행 고도와 비교
    const samples: Array<{ point: GeoPoint; altMslM: number; leg: number }> = [];
    for (let i = 0; i < legs.length; i++) {
      const { a, b } = legs[i];
      const n = Math.max(1, Math.ceil(distanceM(a, b) / 10));
      for (let k = 0; k <= n; k++) {
        const t = k / n;
        samples.push({
          point: { latDeg: a.latDeg + (b.latDeg - a.latDeg) * t, lonDeg: a.lonDeg + (b.lonDeg - a.lonDeg) * t },
          altMslM: home.altMslM + a.altRelM + (b.altRelM - a.altRelM) * t,
          leg: i,
        });
      }
    }
    const ground = await sampleTerrain(samples.map((s) => s.point));
    let worstLeg = -1;
    let unknown = 0;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      const g = ground[i];
      if (g === null) {
        unknown++;
        continue;
      }
      const clearance = s.altMslM - g;
      if (minClearanceM === null || clearance < minClearanceM) {
        minClearanceM = clearance;
        worstLeg = s.leg;
      }
    }
    // 높이를 못 읽은 곳을 괜찮다고 보면 안 된다: 바로 그곳에 건물이 있을 수 있다
    if (unknown && terrainKnown) problems.push(`지면 높이를 못 읽은 지점이 ${unknown}곳 있음. 잠시 뒤 다시 점검할 것`);
    if (minClearanceM !== null && minClearanceM < MIN_CLEARANCE_M) {
      problems.push(
        `${legs[worstLeg].where}에서 지면 여유 ${Math.round(minClearanceM)} m (최소 ${MIN_CLEARANCE_M} m 필요). 고도를 올릴 것`,
      );
    }
    if (!terrainKnown) notes.push('지형 자료 없음: 이륙 지점 높이의 평지로 보고 계산함. 실제 지형은 직접 확인');
  }
  if (home && airspace && path.length >= 2) {
    const result = checkPath(legs.flatMap(({ a, b, where }) => sampleLeg(a, a.altRelM, b, b.altRelM, where)), home, airspace);
    problems.push(...result.problems);
    notes.push(...result.notes);
  }
  if (national?.length) {
    // 국가 공역: 경로가 금지·제한구역, 관제권을 지나면 승인이 필요하다고 알린다 (승인 여부는 알 수 없어 막지는 않는다)
    const seen = new Map<string, NationalZone>();
    for (const { a, b } of legs) {
      const n = Math.max(1, Math.ceil(distanceM(a, b) / 50));
      for (let k = 0; k <= n; k++) {
        const p = { latDeg: a.latDeg + (b.latDeg - a.latDeg) * (k / n), lonDeg: a.lonDeg + (b.lonDeg - a.lonDeg) * (k / n) };
        for (const z of nationalBlocking(p, national)) seen.set(z.id, z);
      }
    }
    for (const z of seen.values()) notes.push(`${NATIONAL_LABEL[z.kind]} ${z.name} 안을 지남 · 비행 승인 필요`);
  }
  const ageMin = (Date.now() - mission.createdAtMs) / 60000;
  if (ageMin > 30) notes.push(`${Math.round(ageMin)}분 전에 만든 임무. 지금 상황에 맞는지 확인`);
  return { ok: problems.length === 0, problems, notes, totalDistanceM: total, minClearanceM };
}
