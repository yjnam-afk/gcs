import { describe, expect, it } from 'vitest';
import { distanceM, offsetM } from '../core/geo';
import type { HomePosition, Mission } from '../core/types';
import { simAt, simulateFlight } from './simulate';

const home: HomePosition = { latDeg: 37.6, lonDeg: 127.0, altMslM: 100 };
const speeds = { cruiseMs: 10, returnMs: 8, climbMs: 2.5, descentMs: 1.5 };
const far = offsetM(home, 1000, 0);

describe('경로 미리 날려 보기', () => {
  it('이륙 → 이동 → 복귀 시간을 속도로 셈한다', () => {
    const m: Mission = { name: 't', createdAtMs: 0, items: [
      { kind: 'TAKEOFF', ...home, altRelM: 50 },
      { kind: 'WAYPOINT', ...far, altRelM: 50 },
      { kind: 'RTL', latDeg: 0, lonDeg: 0, altRelM: 0 },
    ] };
    const sim = simulateFlight(m, home, speeds);
    // 오르기 20초 + 1 km 100초 + 돌아오기 125초 + 내리기 33초
    expect(sim.totalS).toBeCloseTo(20 + 100 + 125 + 50 / 1.5, 0);
    expect(sim.lengthM).toBeCloseTo(2000, -1);
    const mid = simAt(sim, 70);
    expect(distanceM(home, mid)).toBeCloseTo(500, -1);
    expect(mid.altRelM).toBeCloseTo(50, 3);
    expect(simAt(sim, 1e9).altRelM).toBe(0);
  });

  it('머무는 시간 · 짐 내려놓기 · 되돌아가기 횟수를 반영한다', () => {
    const m: Mission = { name: 't', createdAtMs: 0, items: [
      { kind: 'TAKEOFF', ...home, altRelM: 30 },
      { kind: 'WAYPOINT', ...far, altRelM: 30, raw: { command: 16, frame: 3, params: [10, 0, 0, 0], x: 0, y: 0, z: 0 } },
      { kind: 'WAYPOINT', ...far, altRelM: 30, raw: { command: 94, frame: 3, params: [33, 0, 0, 0], x: 0, y: 0, z: 0 } },
      { kind: 'WAYPOINT', ...offsetM(home, 1000, 100), altRelM: 30 },
      { kind: 'JUMP', latDeg: 0, lonDeg: 0, altRelM: 0, jumpTo: 2, repeat: 1 },
    ] };
    const sim = simulateFlight(m, home, speeds);
    const place = 29 / 1.5 + 3 + 29 / 2.5; // 1 m 까지 내려가 3초 뒤 올라온다
    expect(sim.totalS).toBeCloseTo(12 + 100 + 10 + place + 10 + 10 + place + 10, 0);
    const low = Math.min(...sim.keys.map((k) => k.altRelM).slice(1));
    expect(low).toBeCloseTo(1, 3);
  });
});
