import { describe, expect, it } from 'vitest';
import { distanceM, offsetM, toLocalM } from '../core/geo';
import type { HomePosition } from '../core/types';
import { buildSwarmMission, planSwarmGrid, planSwarmOrbit, planSwarmPerimeter, planSwarmSpiral, splitLines, SWARM_ALT_STEP_M, withLaps, type SwarmMember } from './swarm';

const center = { latDeg: 37.512, lonDeg: 127.059 };
const flat = async (points: unknown[]) => points.map(() => 20);
let nextId = 1;
/** 구역 중심에서 북·동으로 (m) 떨어진 곳에 있는 기체 */
const member = (northM: number, eastM: number, cruiseMs = 10): SwarmMember => ({ sysId: nextId++, position: offsetM(center, northM, eastM), cruiseMs });

describe('군집 정찰 임무 배정', () => {
  it('줄 나누기: 누구나 1줄 이상, 합은 그대로, 빠른 기체가 더 맡는다', () => {
    expect(splitLines(9, [10, 10, 10])).toEqual([3, 3, 3]);
    expect(splitLines(3, [10, 10, 10])).toEqual([1, 1, 1]);
    const uneven = splitLines(10, [18, 7, 7]);
    expect(uneven.reduce((a, b) => a + b, 0)).toBe(10);
    expect(uneven[0]).toBeGreaterThan(uneven[1]);
    expect(Math.min(...uneven)).toBeGreaterThanOrEqual(1);
  });

  it('격자 수색: 구역을 겹치지 않는 띠로 나누고, 빠짐없이 덮는다', () => {
    // 동서로 긴 구역(600×300) → 줄은 동서, 띠는 남북으로 나뉜다
    const members = [member(-400, -100), member(-400, 0), member(-400, 100)];
    const shares = planSwarmGrid(center, { widthM: 600, lengthM: 300, heightM: 60, spacingM: 50 }, members);
    expect(shares).toHaveLength(3);
    const lineNorths = shares.map((s) => [...new Set(s.points.map((p) => Math.round(toLocalM(center, p).northM)))].sort((a, b) => a - b));
    const all = lineNorths.flat().sort((a, b) => a - b);
    expect(all).toEqual([-150, -100, -50, 0, 50, 100, 150]); // 7줄 모두, 중복 없이
    // 띠는 서로 겹치지 않는다
    const ranges = lineNorths.map((l) => [l[0], l[l.length - 1]]).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < ranges.length; i += 1) expect(ranges[i][0]).toBeGreaterThan(ranges[i - 1][1]);
    // 층은 서로 다르다 (높이로 떼어 놓는다)
    expect(new Set(shares.map((s) => s.layer)).size).toBe(3);
  });

  it('격자 수색: 가까운 띠를 맡는다 (동선이 서로 엇갈리지 않는다)', () => {
    // 남북으로 긴 구역 → 띠는 서→동. 서쪽 기체가 서쪽 띠, 동쪽 기체가 동쪽 띠
    const west = member(-500, -300);
    const east = member(-500, 300);
    const [a, b] = planSwarmGrid(center, { widthM: 400, lengthM: 600, heightM: 60, spacingM: 50 }, [east, west]);
    const meanEast = (s: { points: { latDeg: number; lonDeg: number }[] }): number => s.points.reduce((acc, p) => acc + toLocalM(center, p).eastM, 0) / s.points.length;
    expect(meanEast(a)).toBeGreaterThan(0); // east 기체
    expect(meanEast(b)).toBeLessThan(0); // west 기체
    // 들어가는 점은 그 기체에서 가까운 남쪽 끝
    expect(toLocalM(center, a.points[0]).northM).toBeLessThan(0);
    expect(toLocalM(center, b.points[0]).northM).toBeLessThan(0);
  });

  it('격자 수색: 빠른 기체가 줄을 더 맡아 끝나는 시각이 비슷해진다', () => {
    const fast = member(-400, 0, 18);
    const slow = member(-400, 50, 7);
    const [f, s] = planSwarmGrid(center, { widthM: 600, lengthM: 600, heightM: 60, spacingM: 50 }, [fast, slow]);
    expect(f.points.length).toBeGreaterThan(s.points.length);
    expect(Math.abs(f.timeS - s.timeS) / Math.max(f.timeS, s.timeS)).toBeLessThan(0.35);
  });

  it('기체가 구역의 줄 수보다 많아도 한 줄씩은 맡는다', () => {
    const members = [member(0, -200), member(0, -100), member(0, 100), member(0, 200)];
    const shares = planSwarmGrid(center, { widthM: 60, lengthM: 300, heightM: 60, spacingM: 60 }, members);
    for (const s of shares) expect(s.points.length).toBeGreaterThanOrEqual(2);
  });

  it('선회 감시: 같은 원 위에 고르게 벌린다', () => {
    const members = [member(-300, 0), member(0, 300), member(300, 0)];
    const shares = planSwarmOrbit(center, 120, members);
    const starts = shares.map((s) => s.points[0]);
    for (const p of starts) expect(distanceM(center, p)).toBeCloseTo(120, 0);
    // 첫 점끼리의 거리 = 원에 내접한 정삼각형의 변 (120·√3)
    expect(distanceM(starts[0], starts[1])).toBeCloseTo(120 * Math.sqrt(3), 0);
    expect(distanceM(starts[1], starts[2])).toBeCloseTo(120 * Math.sqrt(3), 0);
    // 각자 가까운 자리로 들어간다
    shares.forEach((s, i) => expect(distanceM(members[i].position, s.points[0])).toBeLessThan(250));
    // 원을 닫는다
    for (const s of shares) expect(distanceM(s.points[0], s.points[s.points.length - 1])).toBeLessThan(0.5);
  });

  it('임무: 층만큼 높이를 벌리고, 격자는 복귀로 끝난다', async () => {
    const home: HomePosition = { ...center, altMslM: 20 };
    const members = [member(0, -50), member(0, 50)];
    const shares = planSwarmGrid(center, { widthM: 300, lengthM: 300, heightM: 50, spacingM: 50 }, members);
    const missions = await Promise.all(shares.map((s) => buildSwarmMission(home, s, { kind: 'grid', heightM: 50, laps: 1 }, flat)));
    missions.forEach((m, i) => {
      expect(m.items[0].kind).toBe('TAKEOFF');
      expect(m.items[m.items.length - 1].kind).toBe('RTL');
      const alts = m.items.filter((it) => it.kind === 'WAYPOINT').map((it) => it.altRelM);
      expect(Math.min(...alts)).toBe(50 + shares[i].layer * SWARM_ALT_STEP_M);
    });
  });

  it('임무: 장애물을 넘느라 높아져도 기체끼리 층은 그대로 벌어진다 (이륙 포함)', async () => {
    const home: HomePosition = { ...center, altMslM: 20 };
    // 어디나 60 m 높이의 장애물 면 → 모두 그 위로 올라가야 한다
    const tall = async (points: unknown[]) => points.map(() => 80);
    const members = [member(-300, -50), member(-300, 50), member(-300, 150)];
    const shares = planSwarmGrid(center, { widthM: 300, lengthM: 300, heightM: 40, spacingM: 50 }, members);
    const missions = await Promise.all(shares.map((s) => buildSwarmMission(home, s, { kind: 'grid', heightM: 40, laps: 1 }, tall)));
    const byLayer = missions.map((m, i) => ({
      layer: shares[i].layer,
      takeoff: m.items[0].altRelM,
      waypoints: m.items.filter((it) => it.kind === 'WAYPOINT').map((it) => it.altRelM),
    })).sort((a, b) => a.layer - b.layer);
    for (let i = 1; i < byLayer.length; i += 1) {
      // 같은 종류의 지점끼리는 층마다 정확히 한 층씩 높다 (전에는 장애물 높이에 묻혀 모두 같은 고도였다)
      expect(byLayer[i].takeoff - byLayer[i - 1].takeoff).toBe(SWARM_ALT_STEP_M);
      expect(Math.min(...byLayer[i].waypoints) - Math.min(...byLayer[i - 1].waypoints)).toBe(SWARM_ALT_STEP_M);
    }
  });

  it('선회 여러 바퀴: 길이와 시간에 바퀴 수가 들어간다', () => {
    const [one] = planSwarmOrbit(center, 100, [member(-200, 0)]);
    const three = withLaps(one, 3, 10);
    const lap = 2 * Math.PI * 100;
    expect(three.lengthM - one.lengthM).toBeGreaterThan(lap * 2 * 0.95);
    expect(three.lengthM - one.lengthM).toBeLessThan(lap * 2 * 1.02);
    expect(three.timeS).toBeCloseTo(three.lengthM / 10, 3);
  });

  it('임무: 멈출 때까지 도는 선회는 복귀 없이 되돌아가기로 끝난다', async () => {
    const home: HomePosition = { ...center, altMslM: 20 };
    const [share] = planSwarmOrbit(center, 100, [member(-200, 0)]);
    const forever = await buildSwarmMission(home, share, { kind: 'orbit', heightM: 40, laps: 0 }, flat);
    expect(forever.items[forever.items.length - 1]).toMatchObject({ kind: 'JUMP', jumpTo: 2, repeat: -1 });
    const thrice = await buildSwarmMission(home, share, { kind: 'orbit', heightM: 40, laps: 3 }, flat);
    expect(thrice.items.slice(-3).map((it) => it.kind)).toEqual(['JUMP', 'WAYPOINT', 'RTL']);
    // 돌아오는 지점은 이륙 지점 위, 자기 층 높이
    const back = thrice.items[thrice.items.length - 2];
    expect(distanceM(back, home)).toBeLessThan(1);
    expect(back.altRelM).toBe(thrice.items[0].altRelM);
  });

  it('경계 순찰: 둘레 위에 같은 거리로 벌려 서고, 각자 닫힌 한 바퀴를 돈다', () => {
    const members = [member(-300, -50), member(-300, 0), member(-300, 50), member(-300, 100)];
    const shares = planSwarmPerimeter(center, 200, 100, members);
    const total = 2 * (200 + 100);
    for (const s of shares) {
      // 닫힌 길이고 길이는 둘레와 같다
      expect(distanceM(s.points[0], s.points[s.points.length - 1])).toBeLessThan(1);
      let m = 0;
      for (let k = 1; k < s.points.length; k += 1) m += distanceM(s.points[k - 1], s.points[k]);
      expect(m).toBeGreaterThan(total * 0.99);
      expect(m).toBeLessThan(total * 1.01);
      // 모든 점이 둘레 위에 있다
      for (const p of s.points) {
        const l = toLocalM(center, p);
        const onEdge = Math.abs(Math.abs(l.eastM) - 100) < 1 || Math.abs(Math.abs(l.northM) - 50) < 1;
        expect(onEdge).toBe(true);
        expect(Math.abs(l.eastM)).toBeLessThan(101);
        expect(Math.abs(l.northM)).toBeLessThan(51);
      }
    }
    // 시작 자리는 서로 다르고, 층도 서로 다르다
    const starts = shares.map((s) => s.points[0]);
    for (let a = 0; a < starts.length; a += 1) for (let b = a + 1; b < starts.length; b += 1) expect(distanceM(starts[a], starts[b])).toBeGreaterThan(100);
    // 층은 3개를 돌려 쓴다 (30대라도 고도 제한을 넘지 않게). 둘레에서 이웃한 기체끼리는 층이 달라야 한다
    const bySlot = [...shares].sort((p, q) => Number(/\d+/.exec(p.label)?.[0] ?? 0) - Number(/\d+/.exec(q.label)?.[0] ?? 0)).map((s) => s.layer);
    expect(Math.max(...bySlot)).toBeLessThan(3);
    for (let i = 0; i < bySlot.length; i += 1) expect(bySlot[i]).not.toBe(bySlot[(i + 1) % bySlot.length]);
  });

  it('확대 수색: 고리를 겹치지 않는 띠로 나누고, 중심부터 바깥 끝까지 빠짐없이 맡는다', () => {
    const members = [member(-400, -50), member(-400, 0), member(-400, 50)];
    const shares = planSwarmSpiral(center, 600, 40, members, 50); // 반 변 300 m, 간격 50 m → 고리 6개
    const ringOf = (p: { latDeg: number; lonDeg: number }): number => {
      const l = toLocalM(center, p);
      return Math.round(Math.max(Math.abs(l.northM), Math.abs(l.eastM)) / 50);
    };
    const bands = shares.map((s) => [...new Set(s.points.map(ringOf))].sort((a, b) => a - b));
    expect(bands.flat().sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]); // 중심(0)과 고리 6개, 중복 없이
    for (const b of bands) for (let k = 1; k < b.length; k += 1) expect(b[k] - b[k - 1]).toBe(1); // 띠는 이어진 고리
    // 안쪽 띠일수록 고리가 많다 (바깥 고리가 길어서 길이를 맞추면 그렇게 된다)
    const byLayer = shares.slice().sort((a, b) => a.layer - b.layer).map((s) => new Set(s.points.map(ringOf)).size);
    expect(byLayer[0]).toBeGreaterThanOrEqual(byLayer[byLayer.length - 1]);
    // 가장 늦게 끝나는 기체가 혼자 다 도는 것보다 훨씬 빨리 끝난다
    const [alone] = planSwarmSpiral(center, 600, 40, [member(-400, 0)], 50);
    expect(Math.max(...shares.map((s) => s.timeS))).toBeLessThan(alone.timeS * 0.6);
  });

  it('확대 수색: 기체가 고리보다 많아도 한 대에 한 고리씩은 돌아간다', () => {
    const members = [member(-200, -30), member(-200, -10), member(-200, 10), member(-200, 30)];
    const shares = planSwarmSpiral(center, 120, 40, members, 50); // 간격대로면 고리 1개
    expect(shares).toHaveLength(4);
    for (const s of shares) expect(s.points.length).toBeGreaterThanOrEqual(5);
  });

  it('임무: 경계 순찰도 횟수만큼 되돌아가 돈다', async () => {
    const home: HomePosition = { ...center, altMslM: 20 };
    const [share] = planSwarmPerimeter(center, 200, 100, [member(-200, 0)]);
    const twice = await buildSwarmMission(home, share, { kind: 'perimeter', heightM: 40, laps: 2 }, flat);
    expect(twice.items.slice(-3)).toMatchObject([{ kind: 'JUMP', jumpTo: 2, repeat: 1 }, { kind: 'WAYPOINT' }, { kind: 'RTL' }]);
    const spiral = await buildSwarmMission(home, planSwarmSpiral(center, 300, 40, [member(-200, 0)])[0], { kind: 'spiral', heightM: 40, laps: 3 }, flat);
    expect(spiral.items.some((it) => it.kind === 'JUMP')).toBe(false); // 확대 수색은 한 번만
  });

  it('빠른 기체: 모서리를 지나쳐 밀려 나가는 곳의 건물도 넘는 높이로 잡는다', async () => {
    const home: HomePosition = { ...center, altMslM: 20 };
    // 북쪽으로 200 m 간 뒤 동쪽으로 꺾는 길. 꺾는 곳에서 북으로 30~50 m 더 간 자리에 100 m 건물
    const corner = offsetM(center, 200, 0);
    const share = { sysId: 1, label: '', points: [corner, offsetM(center, 200, 200)], layer: 0, lengthM: 0, timeS: 0 };
    const tower = async (points: Array<{ latDeg: number; lonDeg: number }>) => points.map((p) => {
      const l = toLocalM(center, p);
      return l.northM > 225 && l.northM < 255 && Math.abs(l.eastM) < 10 ? 120 : 20;
    });
    const slow = await buildSwarmMission(home, share, { kind: 'grid', heightM: 40, laps: 1, cruiseMs: 5 }, tower);
    const fast = await buildSwarmMission(home, share, { kind: 'grid', heightM: 40, laps: 1, cruiseMs: 18 }, tower);
    expect(slow.items[1].altRelM).toBe(40); // 느린 기체는 그 건물까지 가지 않는다
    expect(fast.items[1].altRelM).toBeGreaterThanOrEqual(120); // 건물 100 m + 여유 20 m
  });
});
