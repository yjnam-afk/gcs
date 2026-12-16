import { describe, expect, it } from 'vitest';
import { distanceM, offsetM } from './geo';
import { missionRoute, pointsAlong } from './route';

const home = { latDeg: 37.5, lonDeg: 127, altMslM: 20 };
const at = (n: number, e: number, altRelM: number) => ({ ...offsetM(home, n, e), altRelM });

describe('앞길', () => {
  it('꺾인 길을 따라 거리마다 짚고, 끝을 넘으면 끝점에서 멈춘다', () => {
    const route = [at(0, 0, 10), at(100, 0, 30), at(100, 100, 30)];
    const p = pointsAlong(route, [50, 150, 500, 900]);
    expect(p).toHaveLength(3);
    expect(distanceM(p[0], at(50, 0, 0))).toBeLessThan(1);
    expect(p[0].altRelM).toBeCloseTo(20, 0);
    expect(distanceM(p[1], at(100, 50, 0))).toBeLessThan(1);
    expect(distanceM(p[2], at(100, 100, 0))).toBeLessThan(1);
  });

  it('임무는 남은 경유점과 돌아오는 길까지 본다', () => {
    const wp = (n: number) => ({ kind: 'WAYPOINT' as const, ...at(n, 0, 40) });
    const r = missionRoute({ name: '', createdAtMs: 0, items: [{ kind: 'TAKEOFF', latDeg: 0, lonDeg: 0, altRelM: 40 }, wp(100), wp(200), { kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 }] }, 2, home);
    expect(r.map((p) => Math.round(distanceM(p, home)))).toEqual([200, 0]);
    expect(r[1].altRelM).toBe(40);
  });
});
