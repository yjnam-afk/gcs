/** 기체가 앞으로 지나갈 길 (지도가 앞길의 건물을 미리 받는 데 쓴다) */
import { bearingDeg, distanceM, offsetM } from './geo';
import type { VehicleEntry } from './store';
import type { GeoPoint, Mission } from './types';

export interface RoutePoint extends GeoPoint { altRelM: number }

const point = (it: { latDeg: number; lonDeg: number; altRelM: number }): RoutePoint => ({ latDeg: it.latDeg, lonDeg: it.lonDeg, altRelM: it.altRelM });

/** 임무의 남은 길. 이륙 항목은 이륙 지점 위, 복귀는 이륙 지점으로 본다 */
export function missionRoute(mission: Mission, from: number, home: GeoPoint | null): RoutePoint[] {
  const out: RoutePoint[] = [];
  let alt = 0;
  for (const it of mission.items.slice(Math.max(0, from))) {
    if (it.kind === 'WAYPOINT') out.push(point(it));
    else if (it.kind === 'TAKEOFF' && home) out.push({ ...home, altRelM: it.altRelM });
    else if (it.kind === 'RTL' && home) out.push({ latDeg: home.latDeg, lonDeg: home.lonDeg, altRelM: alt });
    if (it.altRelM) alt = it.altRelM;
  }
  return out;
}

/** 지금 자리에서 앞으로 갈 길. 목적지를 모르면 지나온 방향으로 곧게 본다 */
export function routeAhead(entry: VehicleEntry, goto: GeoPoint | null, track: GeoPoint | null): RoutePoint[] {
  const f = entry.frame;
  if (!f) return [];
  const here: RoutePoint = { latDeg: f.latDeg, lonDeg: f.lonDeg, altRelM: f.altRelM };
  const home = entry.info.home;
  if (f.mode === 'AUTO' && entry.mission) return [here, ...missionRoute(entry.mission, f.missionSeq, home)];
  if (f.mode === 'RTL' && home) return [here, { latDeg: home.latDeg, lonDeg: home.lonDeg, altRelM: f.altRelM }];
  if (f.mode === 'GUIDED' && goto) return [here, { ...goto, altRelM: f.altRelM }];
  if (track && f.groundSpeedMs > 1 && distanceM(track, f) > 0.5) {
    const b = (bearingDeg(track, f) * Math.PI) / 180;
    const p = offsetM(f, Math.cos(b) * f.groundSpeedMs * 60, Math.sin(b) * f.groundSpeedMs * 60);
    return [here, { ...p, altRelM: f.altRelM }];
  }
  return [here];
}

/** 길을 따라 distances(m) 만큼 간 곳들. 길보다 멀면 끝점 하나로 */
export function pointsAlong(route: readonly RoutePoint[], distances: readonly number[]): RoutePoint[] {
  const out: RoutePoint[] = [];
  if (route.length < 2) return out;
  let leg = 1;
  let before = 0;
  let len = distanceM(route[0], route[1]);
  for (const d of distances) {
    while (d > before + len && leg < route.length - 1) { before += len; leg += 1; len = distanceM(route[leg - 1], route[leg]); }
    const t = len > 0 ? Math.min(1, (d - before) / len) : 1;
    const a = route[leg - 1];
    const b = route[leg];
    out.push({ latDeg: a.latDeg + (b.latDeg - a.latDeg) * t, lonDeg: a.lonDeg + (b.lonDeg - a.lonDeg) * t, altRelM: a.altRelM + (b.altRelM - a.altRelM) * t });
    if (t >= 1 && leg === route.length - 1) break;
  }
  return out;
}
