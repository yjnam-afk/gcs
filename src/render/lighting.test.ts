import { describe, expect, it } from 'vitest';
import { dayness, sunElevationDeg } from './lighting';

const kst = (text: string): Date => new Date(`${text}+09:00`);
const GIMCHEON = [36.176, 128.162] as const;

describe('해의 높이', () => {
  it('동지 무렵 김천: 한낮 30도쯤, 일출 07:33 · 일몰 17:13 무렵에 지평선을 지난다', () => {
    expect(sunElevationDeg(kst('2026-12-18T12:24:00'), ...GIMCHEON)).toBeGreaterThan(29);
    expect(sunElevationDeg(kst('2026-12-18T12:24:00'), ...GIMCHEON)).toBeLessThan(32);
    expect(Math.abs(sunElevationDeg(kst('2026-12-18T17:13:00'), ...GIMCHEON))).toBeLessThan(1.5);
    expect(Math.abs(sunElevationDeg(kst('2026-12-18T07:33:00'), ...GIMCHEON))).toBeLessThan(1.5);
    expect(sunElevationDeg(kst('2026-12-18T00:00:00'), ...GIMCHEON)).toBeLessThan(-50);
  });
  it('하지 무렵은 저녁 7시에도 해가 떠 있다 (계절에 따라 일몰이 달라진다)', () => {
    expect(sunElevationDeg(kst('2026-06-21T19:00:00'), ...GIMCHEON)).toBeGreaterThan(5);
    expect(sunElevationDeg(kst('2026-12-21T19:00:00'), ...GIMCHEON)).toBeLessThan(-15);
  });
  it('낮의 정도: 해가 6도 위면 1, 6도 아래면 0, 그 사이는 차츰', () => {
    expect(dayness(20)).toBe(1);
    expect(dayness(-20)).toBe(0);
    expect(dayness(0)).toBeCloseTo(0.5, 5);
  });
});
