import { describe, expect, it } from 'vitest';
import type { HomePosition, Mission, MissionItem } from '../core/types';
import { checkMission, requiredAltForLeg } from './plan';

const home = { latDeg: 37.5, lonDeg: 127, altMslM: 20 } as HomePosition;
const item = (kind: MissionItem['kind'], north: number, altRelM: number, over: Partial<MissionItem> = {}): MissionItem =>
  ({ kind, latDeg: 37.5 + north / 111_000, lonDeg: 127, altRelM, ...over }) as MissionItem;
const mission = (...items: MissionItem[]): Mission => ({ name: '시험', items, createdAtMs: Date.now() }) as Mission;
const flat = (h: number | null) => (points: unknown[]) => Promise.resolve(points.map(() => h));

describe('임무 점검', () => {
  const simple = mission(item('TAKEOFF', 0, 40), item('WAYPOINT', 100, 40), item('WAYPOINT', 200, 40));

  it('평지에서는 통과한다', async () => {
    const r = await checkMission(simple, home, flat(20), true);
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('높이를 한 곳이라도 못 읽으면 통과시키지 않는다 ("장애물 없음"과 "모름"은 다르다)', async () => {
    const one = (points: unknown[]) => Promise.resolve(points.map((_, i) => (i === 5 ? null : 20)));
    const r = await checkMission(simple, home, one, true);
    expect(r.ok).toBe(false);
    expect(await requiredAltForLeg(home, { latDeg: 37.501, lonDeg: 127 }, home, one)).toBeNull();
  });

  it('복귀하는 길의 장애물도 본다', async () => {
    // 임무는 동쪽으로 돌아가고, 마지막 지점에서 홈으로 곧장 오는 길에만 높은 건물이 있다
    const round = mission(item('TAKEOFF', 0, 40), item('WAYPOINT', 0, 40, { lonDeg: 127.002 }), item('WAYPOINT', 200, 40, { lonDeg: 127.002 }), item('RTL', 0, 40));
    const tower = (points: Array<{ latDeg: number; lonDeg: number }>) => Promise.resolve(points.map((p) =>
      (Math.abs(p.lonDeg - 127.001) < 0.0003 && Math.abs(p.latDeg - (37.5 + 100 / 111_000)) < 0.0003 ? 90 : 20)));
    const r = await checkMission(round, home, tower as never, true, undefined, undefined, 15);
    expect(r.ok).toBe(false);
  });
});
