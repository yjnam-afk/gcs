/**
 * 만든 임무를 손보는 일: 경유점 옮기기 · 끼워 넣기 · 지우기 · 높이 · 머무는 시간.
 * 원본은 그대로 두고 고친 새 임무를 돌려준다 (되돌리기와 점검이 이것에 기댄다).
 * 번호로 되돌아가는 항목(JUMP)은 끼우거나 지운 만큼 번호를 맞춘다.
 */
import type { GeoPoint, HomePosition, Mission, MissionItem } from '../core/types';
import { distanceM } from '../core/geo';
import type { TerrainSampler } from './plan';
import { RECON_CLEARANCE_M } from './recon';

/** 손볼 수 있는 항목: 자리가 있는 경유점과 착륙 지점 (이륙은 기체가 있는 자리에서 하므로 높이만) */
export const canMove = (it: MissionItem | undefined): boolean => it?.kind === 'WAYPOINT' || it?.kind === 'LAND';
export const canRemove = (mission: Mission, index: number): boolean =>
  mission.items[index]?.kind === 'WAYPOINT' && mission.items.filter((it) => it.kind === 'WAYPOINT').length > 1;

/** 점검 결과는 작성 시각으로 임무를 구별한다: 고칠 때마다 반드시 커져야 한다 */
const renewed = (mission: Mission, items: MissionItem[]): Mission =>
  ({ ...mission, createdAtMs: Math.max(Date.now(), mission.createdAtMs + 1), name: mission.name.endsWith(' · 고침') ? mission.name : `${mission.name} · 고침`, items });

const change = (mission: Mission, index: number, over: Partial<MissionItem>): Mission =>
  renewed(mission, mission.items.map((it, i) => (i === index ? { ...it, ...over } : it)));

export const moveItem = (mission: Mission, index: number, to: GeoPoint): Mission =>
  (canMove(mission.items[index]) ? change(mission, index, { latDeg: to.latDeg, lonDeg: to.lonDeg }) : mission);

export const setItemAlt = (mission: Mission, index: number, altRelM: number): Mission => {
  const it = mission.items[index];
  return it && (it.kind === 'WAYPOINT' || it.kind === 'TAKEOFF') && Number.isFinite(altRelM) ? change(mission, index, { altRelM: Math.max(5, Math.round(altRelM)) }) : mission;
};

/** 경유점에 머무는 시간 (초). MAVLink NAV_WAYPOINT 의 첫째 값 */
const NAV_WAYPOINT = 16;
const RELATIVE_ALT = 3;
export const holdOf = (it: MissionItem | undefined): number => (it?.kind === 'WAYPOINT' && (it.raw?.command ?? NAV_WAYPOINT) === NAV_WAYPOINT ? it.raw?.params[0] ?? 0 : 0);
export function setItemHold(mission: Mission, index: number, seconds: number): Mission {
  const it = mission.items[index];
  if (it?.kind !== 'WAYPOINT' || (it.raw && it.raw.command !== NAV_WAYPOINT) || !Number.isFinite(seconds)) return mission;
  const hold = Math.max(0, Math.min(600, Math.round(seconds)));
  const raw = it.raw ?? { command: NAV_WAYPOINT, frame: RELATIVE_ALT, params: [0, 0, 0, 0] as [number, number, number, number], x: 0, y: 0, z: 0 };
  return change(mission, index, { raw: { ...raw, params: [hold, raw.params[1], raw.params[2], raw.params[3]] } });
}

/** index 번 항목 바로 뒤에 경유점을 넣는다. 높이는 앞뒤 가운데 높은 쪽 */
export function insertAfter(mission: Mission, index: number, at: GeoPoint): Mission {
  const a = mission.items[index];
  if (!a) return mission;
  const b = mission.items.slice(index + 1).find((it) => it.kind === 'WAYPOINT');
  const item: MissionItem = { kind: 'WAYPOINT', latDeg: at.latDeg, lonDeg: at.lonDeg, altRelM: Math.max(a.altRelM, b?.altRelM ?? 0) };
  const items = mission.items.map((it) => (it.kind === 'JUMP' && it.jumpTo !== undefined && it.jumpTo > index ? { ...it, jumpTo: it.jumpTo + 1 } : it));
  items.splice(index + 1, 0, item);
  return renewed(mission, items);
}

export function removeItem(mission: Mission, index: number): Mission {
  if (!canRemove(mission, index)) return mission;
  // 되돌아갈 곳을 지우면 그다음 항목으로 되돌아간다. 다음이 되돌아가기 자신이면 앞 항목으로
  const items = mission.items.filter((_, i) => i !== index);
  return renewed(mission, items.map((it, i) => {
    if (it.kind !== 'JUMP' || it.jumpTo === undefined) return it;
    const to = it.jumpTo > index ? it.jumpTo - 1 : it.jumpTo;
    return { ...it, jumpTo: to >= i ? Math.max(0, i - 1) : to };
  }));
}

/** 지도에서 이을 수 있는 구간: 자리가 있는 항목끼리 (끼워 넣을 곳을 보여 줄 때 쓴다) */
export function gaps(mission: Mission, home: GeoPoint | null): Array<{ after: number; a: MissionItem; b: MissionItem }> {
  const out: Array<{ after: number; a: MissionItem; b: MissionItem }> = [];
  let last = -1;
  mission.items.forEach((it, i) => {
    if (it.kind !== 'TAKEOFF' && it.kind !== 'WAYPOINT' && it.kind !== 'LAND') return;
    const here = it.kind === 'TAKEOFF' && home ? { ...it, latDeg: home.latDeg, lonDeg: home.lonDeg } : it;
    if (last >= 0) {
      const p = mission.items[last];
      out.push({ after: last, a: p.kind === 'TAKEOFF' && home ? { ...p, latDeg: home.latDeg, lonDeg: home.lonDeg } : p, b: here });
    }
    last = i;
  });
  return out;
}

const STEP_M = 10;
/**
 * 옮기거나 끼운 경유점의 높이를 그 자리에 맞춘다.
 *  - 옮기기 전과 같은 "땅(건물 포함) 위 높이"를 지킨다. 끼운 점이면(was 없음) 앞뒤에서 받은 높이를 그대로 둔다
 *  - 앞뒤 구간에 더 높은 것이 있으면 그것을 여유 있게 넘도록 이 점과 이웃 점을 올린다. 내리지는 않는다
 * 높이를 읽지 못한 곳은 손대지 않는다: 올리기 전 점검이 그 사실을 알린다.
 */
export async function settleAlt(mission: Mission, index: number, home: HomePosition, sample: TerrainSampler, was: GeoPoint | null): Promise<Mission> {
  const it = mission.items[index];
  if (it?.kind !== 'WAYPOINT') return mission;
  const legs = gaps(mission, home).filter((g) => mission.items[g.after] === it || g.b === it);
  const back = mission.items.slice(index + 1).find((x) => x.kind !== 'OTHER');
  if (back?.kind === 'RTL') legs.push({ after: index, a: it, b: { ...it, latDeg: home.latDeg, lonDeg: home.lonDeg } });
  const points: GeoPoint[] = [it, was ?? it];
  const range = legs.map(({ a, b }) => {
    const from = points.length;
    const n = Math.max(1, Math.ceil(distanceM(a, b) / STEP_M));
    // 첫 표본이 이륙 지점이면 기체가 서 있는 자리라 장애물로 치지 않는다
    for (let k = a.kind === 'TAKEOFF' ? 1 : 0; k <= n; k += 1) points.push({ latDeg: a.latDeg + ((b.latDeg - a.latDeg) * k) / n, lonDeg: a.lonDeg + ((b.lonDeg - a.lonDeg) * k) / n });
    return [from, points.length] as const;
  });
  const ground = await sample(points);
  const need = range.map(([from, to]) => {
    let top = -Infinity;
    for (let i = from; i < to; i += 1) { const g = ground[i]; if (g !== null && g > top) top = g; }
    return Math.ceil(top + RECON_CLEARANCE_M - home.altMslM);
  });
  const [here, before] = ground;
  const kept = was && here !== null && before !== null ? Math.round(it.altRelM - before + here) : it.altRelM;
  const raise = new Map<MissionItem, number>([[it, Math.max(kept, 15, ...need)]]);
  legs.forEach((g, k) => {
    for (const end of [mission.items[g.after], g.b]) {
      const real = mission.items.find((x) => x === end);
      if (real && real !== it && real.altRelM < need[k]) raise.set(real, Math.max(need[k], raise.get(real) ?? 0));
    }
  });
  return renewed(mission, mission.items.map((x) => (raise.has(x) ? { ...x, altRelM: raise.get(x)! } : x)));
}

/** 이륙과 모든 경유점의 높이를 함께 올리거나 내린다. 가장 낮은 점이 5 m 아래로 내려가지 않는 만큼만 */
export function shiftAlt(mission: Mission, byM: number): Mission {
  const flown = mission.items.filter((it) => it.kind === 'WAYPOINT' || it.kind === 'TAKEOFF');
  if (!flown.length || !Number.isFinite(byM)) return mission;
  const by = Math.max(Math.round(byM), 5 - Math.min(...flown.map((it) => it.altRelM)));
  return by === 0 ? mission : renewed(mission, mission.items.map((it) => (it.kind === 'WAYPOINT' || it.kind === 'TAKEOFF' ? { ...it, altRelM: it.altRelM + by } : it)));
}

/** 마지막 경유점 다음에 할 일: 이륙 지점으로 복귀 · 그 자리에 착륙 · 그 자리에서 대기 */
export type Finish = 'RTL' | 'LAND' | 'HOLD';
/** 끝없이 되도는 임무면 끝이 없다 (null) */
export function finishOf(mission: Mission): Finish | null {
  const last = mission.items[mission.items.length - 1];
  if (!last || (last.kind === 'JUMP' && last.repeat === -1)) return null;
  return last.kind === 'RTL' || last.kind === 'LAND' ? last.kind : 'HOLD';
}
export function setFinish(mission: Mission, finish: Finish): Mission {
  const now = finishOf(mission);
  if (now === null || now === finish) return mission;
  const items = now === 'HOLD' ? [...mission.items] : mission.items.slice(0, -1);
  const at = [...items].reverse().find((it) => it.kind === 'WAYPOINT');
  if (!at) return mission;
  if (finish === 'RTL') items.push({ kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 });
  if (finish === 'LAND') items.push({ kind: 'LAND', latDeg: at.latDeg, lonDeg: at.lonDeg, altRelM: 0 });
  return renewed(mission, items);
}
