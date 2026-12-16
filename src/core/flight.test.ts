import { describe, expect, it } from 'vitest';
import { isFlying } from './flight';
import { nationalUnknown } from './airspace';

describe('떠 있는지', () => {
  it('기체가 알려 주는 값을 먼저 믿고, 없을 때만 고도로 짐작한다', () => {
    expect(isFlying({ armed: true, altRelM: -8, landed: false })).toBe(true); // 이륙 지점보다 낮은 곳을 나는 중
    expect(isFlying({ armed: true, altRelM: 3, landed: true })).toBe(false); // 기압 고도가 밀린 채 땅에 있음
    expect(isFlying({ armed: true, altRelM: 3, landed: null })).toBe(true);
    expect(isFlying({ armed: false, altRelM: 30, landed: false })).toBe(false);
    expect(isFlying(null)).toBe(false);
  });
});

describe('국가 공역을 받은 자리', () => {
  it('받지 않은 칸의 점이 하나라도 있으면 모르는 것이다', () => {
    const a = { latDeg: 37.51, lonDeg: 126.9 }, b = { latDeg: 37.51, lonDeg: 127.1 };
    expect(nationalUnknown([a], undefined)).toBe(true);
    expect(nationalUnknown([a], ['253_75'])).toBe(false);
    expect(nationalUnknown([a, b], ['253_75'])).toBe(true);
  });
});
