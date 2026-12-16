import { describe, expect, it } from 'vitest';
import { distanceM, toLocalM } from '../core/geo';
import type { HomePosition } from '../core/types';
import { buildGridSearch, buildOrbit, gridSearchPoints, orbitPoints, RECON_CLEARANCE_M, swathSpacingM } from './recon';

const home: HomePosition = { latDeg: 37.6185, lonDeg: 127.156, altMslM: 40 };
const center = { latDeg: 37.622, lonDeg: 127.158 };
const flat = async (points: unknown[]) => points.map(() => 40);

describe('정찰 임무 생성', () => {
  it('줄 간격은 카메라가 보는 폭에서 겹침을 뺀 값', () => {
    expect(swathSpacingM(60)).toBe(63); // 2·60·tan(35°)·0.75
    expect(swathSpacingM(5)).toBe(15); // 너무 촘촘해지지 않게 하한
  });

  it('격자 수색: 구역 안을 지그재그로 훑고, 줄은 긴 쪽을 따른다', () => {
    const points = gridSearchPoints(center, { widthM: 300, lengthM: 200, heightM: 60, spacingM: 50 });
    const local = points.map((p) => toLocalM(center, p));
    expect(points).toHaveLength(5 * 2); // 세로 200 m 를 50 m 간격 → 5줄
    for (const l of local) {
      expect(Math.abs(l.eastM)).toBeLessThanOrEqual(150.5);
      expect(Math.abs(l.northM)).toBeLessThanOrEqual(100.5);
    }
    // 줄은 동서(긴 쪽)로 놓이고, 줄 끝에서 다음 줄로 넘어가는 거리는 줄 간격
    expect(Math.abs(local[0].northM - local[1].northM)).toBeLessThan(1);
    expect(distanceM(points[1], points[2])).toBeCloseTo(50, 0);
    expect(distanceM(points[0], points[1])).toBeCloseTo(300, 0);
  });

  it('격자 수색 임무: 이륙 → 경로점 → 복귀, 지면이 높으면 고도를 올린다', async () => {
    // 넷째 경로점 자리에만 지면이 90 m 로 솟아 있다
    const probe = gridSearchPoints(center, { widthM: 300, lengthM: 200, heightM: 60, spacingM: 50 })[3];
    const hill = async (points: Array<{ latDeg: number; lonDeg: number }>) => points.map((p) => (distanceM(p, probe) < 3 ? 90 : 40));
    const m = await buildGridSearch(home, center, { widthM: 300, lengthM: 200, heightM: 60, spacingM: 50 }, 10, hill);
    expect(m.items[0].kind).toBe('TAKEOFF');
    expect(m.items[m.items.length - 1].kind).toBe('RTL');
    expect(m.items.filter((i) => i.kind === 'WAYPOINT')).toHaveLength(10);
    expect(m.items[1].altRelM).toBe(60);
    expect(m.items[4].altRelM).toBe(110); // 지면 90 m + 60 m − 이륙 지점 40 m
    expect(m.name).toContain('격자 수색');
  });

  it('구간 사이에 건물이 있으면 양 끝 경로점을 올려 여유 있게 넘는다', async () => {
    const points = gridSearchPoints(center, { widthM: 300, lengthM: 200, heightM: 40, spacingM: 50 });
    const mid = { latDeg: (points[0].latDeg + points[1].latDeg) / 2, lonDeg: (points[0].lonDeg + points[1].lonDeg) / 2 };
    // 첫 줄 한가운데에 지면 40 m + 건물 85 m
    const tower = async (ps: Array<{ latDeg: number; lonDeg: number }>) => ps.map((p) => (distanceM(p, mid) < 12 ? 125 : 40));
    const m = await buildGridSearch(home, center, { widthM: 300, lengthM: 200, heightM: 40, spacingM: 50 }, 10, tower);
    const need = 125 + RECON_CLEARANCE_M - home.altMslM;
    expect(m.items[1].altRelM).toBe(need);
    expect(m.items[2].altRelM).toBe(need);
    expect(m.items[3].altRelM).toBe(40); // 건물과 상관없는 구간은 그대로
  });

  it('선회 감시: 중심에서 반지름만큼 떨어진 원, 바퀴 수만큼 되풀이', async () => {
    for (const p of orbitPoints(center, 120)) expect(distanceM(center, p)).toBeCloseTo(120, 0);
    const three = await buildOrbit(home, center, { radiusM: 120, heightM: 50, laps: 3 }, 10, flat);
    const jump = three.items.find((i) => i.kind === 'JUMP');
    expect(jump).toMatchObject({ jumpTo: 2, repeat: 2 });
    expect(three.items[three.items.length - 1].kind).toBe('RTL');
    const forever = await buildOrbit(home, center, { radiusM: 120, heightM: 50, laps: 0 }, 10, flat);
    expect(forever.items[forever.items.length - 1]).toMatchObject({ kind: 'JUMP', repeat: -1 });
    const once = await buildOrbit(home, center, { radiusM: 120, heightM: 50, laps: 1 }, 10, flat);
    expect(once.items.some((i) => i.kind === 'JUMP')).toBe(false);
  });
});

import { buildRoadRecon, resamplePath } from './recon';
import { distanceM as dist } from '../core/geo';

describe('도로 정찰', () => {
  const a = { latDeg: 37.5, lonDeg: 127.0 };
  const b = { latDeg: 37.5, lonDeg: 127.005 }; // 약 441 m 동쪽
  it('긴 구간을 60 m 이하 간격으로 다시 찍고 양 끝은 그대로 둔다', () => {
    const pts = resamplePath([a, b], 60);
    expect(pts[0]).toEqual(a);
    expect(pts[pts.length - 1]).toEqual(b);
    for (let i = 1; i < pts.length; i += 1) expect(dist(pts[i - 1], pts[i])).toBeLessThanOrEqual(60.5);
  });
  it('이륙 지점에서 가까운 끝부터 들어가고, 왕복이면 그 끝으로 돌아온 뒤 복귀한다', async () => {
    const home = { latDeg: 37.5, lonDeg: 127.0052, altMslM: 20 };
    const mission = await buildRoadRecon(home, { name: '시험로', points: [a, b] }, { heightM: 50, roundTrip: true }, 8, async (pts) => pts.map(() => 0));
    const way = mission.items.filter((it) => it.kind !== 'RTL' && it.kind !== 'TAKEOFF');
    expect(dist(way[0], b)).toBeLessThan(1);
    expect(dist(way[way.length - 1], b)).toBeLessThan(1);
    expect(way.some((it) => dist(it, a) < 1)).toBe(true);
    expect(mission.items[mission.items.length - 1].kind).toBe('RTL');
    expect(mission.name).toContain('시험로');
  });
});
