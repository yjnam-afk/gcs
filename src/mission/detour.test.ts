import { describe, expect, it } from 'vitest';
import { distanceM, offsetM } from '../core/geo';
import type { GeoPoint, HomePosition } from '../core/types';
import { detour } from './detour';
import { checkMission } from './plan';
import { buildWaypointRoute } from './recon';

const home: HomePosition = { latDeg: 37.52, lonDeg: 126.9, altMslM: 10 };
const at = (e: number, n: number): GeoPoint => offsetM(home, n, e);
/** 이륙 지점 북쪽 200 m 를 가로막은 높은 건물 (동서 120 m, 윗면 250 m) */
const block = async (points: GeoPoint[]): Promise<number[]> => points.map((p) => (Math.abs(distanceM(at(0, 0), { latDeg: p.latDeg, lonDeg: home.lonDeg }) - 200) < 20 && p.latDeg > home.latDeg && distanceM({ ...home }, { latDeg: home.latDeg, lonDeg: p.lonDeg }) < 60 ? 250 : 10));
const limits = { capM: 120 };

describe('높은 건물 돌아가기', () => {
  it('막히지 않은 길은 그대로 둔다', async () => {
    const r = await detour([home, at(100, 0), home], block, { topMslM: 110, marginM: 15 });
    expect(r.changed).toBe(false);
  });
  it('막힌 길은 여유를 두고 돌아간다', async () => {
    const r = await detour([home, at(0, 400), home], block, { topMslM: 110, marginM: 15 });
    expect(r.changed).toBe(true);
    const way = r.route;
    let len = 0;
    for (let i = 1; i < way.length; i += 1) len += distanceM(way[i - 1], way[i]);
    expect(len).toBeLessThan(1000);
    expect((await block(way)).every((h) => h === 10)).toBe(true);
  });
  it('건물 위에 찍은 점은 빼고 지나간다', async () => {
    const r = await detour([home, at(0, 200), at(0, 400), home], block, { topMslM: 110, marginM: 15 });
    expect(r.dropped).toBe(1);
  });
  it('만든 임무가 높이 상한 점검을 통과한다', async () => {
    const airspace = { fence: { enabled: true, radiusM: 1000, maxAltM: 120 }, zones: [], rally: [], friends: [] };
    const before = await buildWaypointRoute(home, [at(0, 400), at(100, 400)], { heightM: 40 }, 8, block);
    expect((await checkMission(before, home, block, true, airspace)).ok).toBe(false);
    const after = await buildWaypointRoute(home, [at(0, 400), at(100, 400)], { heightM: 40 }, 8, block, limits);
    const check = await checkMission(after, home, block, true, airspace);
    expect(check.problems).toEqual([]);
  });
  it('금지 구역 안에 찍은 점은 말없이 빼지 않는다', async () => {
    const r = await detour([home, at(0, 400), home], block, { topMslM: 110, marginM: 15, closed: (p) => p.latDeg > at(0, 380).latDeg });
    expect(r.changed).toBe(false);
  });
});
