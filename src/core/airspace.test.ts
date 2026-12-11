import { describe, expect, it } from 'vitest';
import { checkPath, fenceState, nearestRally, parseAirspace, sampleLeg, zoneStates, type AirspaceConfig, type Zone } from './airspace';
import { offsetM } from './geo';

const home = { latDeg: 37.6, lonDeg: 127.1, altMslM: 30 };
const fence = { enabled: true, radiusM: 500, maxAltM: 120 };
const zone = (kind: Zone['kind'], northM: number): Zone => ({
  id: 'z', name: '시험', kind, center: offsetM(home, northM, 0), radiusM: 50, floorM: 0, ceilingM: 100,
});

describe('지오펜스', () => {
  it('안쪽이면 이탈도 접근도 아니다', () => {
    const s = fenceState(offsetM(home, 100, 0), 50, home, fence)!;
    expect(s.breached).toBe(false);
    expect(s.near).toBe(false);
    expect(s.edgeM).toBeCloseTo(400, 0);
  });
  it('경계 30 m 안이면 접근, 넘으면 이탈', () => {
    expect(fenceState(offsetM(home, 480, 0), 50, home, fence)!.near).toBe(true);
    expect(fenceState(offsetM(home, 520, 0), 50, home, fence)!.breached).toBe(true);
  });
  it('높이 상한도 본다', () => {
    expect(fenceState(home, 115, home, fence)!.near).toBe(true);
    expect(fenceState(home, 125, home, fence)!.breached).toBe(true);
  });
  it('꺼져 있으면 판단하지 않는다', () => {
    expect(fenceState(offsetM(home, 900, 0), 50, home, { ...fence, enabled: false })).toBeNull();
  });
});

describe('구역', () => {
  it('높이 범위 안에서 안쪽이면 진입', () => {
    const [s] = zoneStates(offsetM(home, 200, 0), 50, [zone('prohibited', 200)]);
    expect(s.inside).toBe(true);
  });
  it('구역 위로 충분히 높으면 해당 없음', () => {
    expect(zoneStates(offsetM(home, 200, 0), 130, [zone('prohibited', 200)])).toHaveLength(0);
  });
  it('가장자리 30 m 안이면 접근', () => {
    const [s] = zoneStates(offsetM(home, 130, 0), 50, [zone('prohibited', 200)]);
    expect(s.inside).toBe(false);
    expect(s.edgeM).toBeCloseTo(20, 0);
  });
});

describe('경로 점검', () => {
  const config = (zones: Zone[]): AirspaceConfig => ({ fence, zones, rally: [], friends: [] });
  it('금지 구역을 지나면 막고, 제한 구역은 알리기만 한다', () => {
    const leg = sampleLeg(home, 50, offsetM(home, 400, 0), 50, '구간 1');
    expect(checkPath(leg, home, config([zone('prohibited', 200)])).problems).toHaveLength(1);
    const restricted = checkPath(leg, home, config([zone('restricted', 200)]));
    expect(restricted.problems).toHaveLength(0);
    expect(restricted.notes).toHaveLength(1);
  });
  it('펜스 밖으로 나가는 경로를 막는다', () => {
    const leg = sampleLeg(home, 50, offsetM(home, 700, 0), 50, '구간 1');
    expect(checkPath(leg, home, config([])).problems[0]).toContain('지오펜스 밖');
  });
  it('구역 위로 넘어가면 통과', () => {
    const leg = sampleLeg(home, 115, offsetM(home, 400, 0), 115, '구간 1');
    expect(checkPath(leg, home, config([zone('prohibited', 200)])).problems).toHaveLength(0);
  });
});

describe('랠리 포인트', () => {
  it('가장 가까운 지점을 고른다 (이륙 지점 포함)', () => {
    const rally = [{ id: 'a', name: 'R1', ...offsetM(home, 300, 0) }];
    expect(nearestRally(offsetM(home, 280, 0), home, rally)!.name).toBe('R1');
    expect(nearestRally(offsetM(home, 20, 0), home, rally)!.isHome).toBe(true);
  });
});

describe('저장값 읽기', () => {
  it('모양이 다르면 기본값', () => {
    expect(parseAirspace({ fence: 1 }).fence.enabled).toBe(true);
    expect(parseAirspace(null).zones).toEqual([]);
  });
  it('잘못된 항목만 버린다', () => {
    const parsed = parseAirspace({ fence, zones: [zone('prohibited', 0), { id: 1 }], rally: [{ id: 'a', name: 'R1', latDeg: 1, lonDeg: 2 }, {}] });
    expect(parsed.zones).toHaveLength(1);
    expect(parsed.rally).toHaveLength(1);
  });
});
