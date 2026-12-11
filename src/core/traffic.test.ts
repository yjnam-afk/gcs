import { describe, expect, it } from 'vitest';
import { identify, proximity } from './traffic';
import { offsetM } from './geo';
import { profileFor, returnConfigFor } from './profiles';
import type { TrafficContact } from './types';

const own = { latDeg: 37.6, lonDeg: 127.1, altMslM: 80 };
const contact = (over: Partial<TrafficContact>): TrafficContact => ({
  id: '71BE01', callsign: 'HL9412', ...offsetM(own, 500, 0), altMslM: 100, headingDeg: 0, speedMs: 30, climbMs: 0,
  squawk: null, emitter: '헬리콥터', source: 'adsb', timeMs: 0, ...over,
});

describe('피아 식별', () => {
  it('호출부호가 있으면 식별, 등록돼 있으면 아군', () => {
    expect(identify(contact({}), [])).toBe('identified');
    expect(identify(contact({}), ['hl9412'])).toBe('friendly');
    expect(identify(contact({}), ['71be01'])).toBe('friendly');
  });
  it('호출부호가 없거나 탐지 장비가 본 것은 미확인', () => {
    expect(identify(contact({ callsign: '' }), [])).toBe('unknown');
    expect(identify(contact({ source: 'sensor', callsign: 'X' }), [])).toBe('unknown');
  });
  it('미확인이라도 식별 번호를 아군으로 등록하면 아군', () => {
    expect(identify(contact({ callsign: '', id: 'RADAR-7', source: 'sensor' }), ['radar-7'])).toBe('friendly');
  });
});

describe('근접 판단', () => {
  it('식별된 비행체: 1 km·150 m 안이면 경고, 300 m·60 m 안이면 비상', () => {
    expect(proximity(own, contact({}), 'identified').level).toBe('warning');
    expect(proximity(own, contact({ ...offsetM(own, 200, 0), altMslM: 100 }), 'identified').level).toBe('emergency');
    expect(proximity(own, contact({ ...offsetM(own, 1500, 0) }), 'identified').level).toBe('none');
  });
  it('높이가 충분히 다르면 가까워도 알리지 않는다', () => {
    expect(proximity(own, contact({ altMslM: 400 }), 'identified').level).toBe('none');
  });
  it('미확인은 더 일찍, 아군은 아주 가까울 때만', () => {
    const far = contact({ ...offsetM(own, 1300, 0) });
    expect(proximity(own, far, 'unknown').level).toBe('warning');
    expect(proximity(own, far, 'identified').level).toBe('none');
    expect(proximity(own, contact({}), 'friendly').level).toBe('none');
  });
});

describe('기종 프로필', () => {
  it('기종마다 복귀 계산 기준이 다르다', () => {
    const quad = returnConfigFor(profileFor('Quadrotor'));
    const vtol = returnConfigFor(profileFor('VTOL'));
    expect(vtol.returnSpeedMs).toBeGreaterThan(quad.returnSpeedMs);
    expect(vtol.defaultDrainPctPerS).toBeLessThan(quad.defaultDrainPctPerS);
  });
  it('모르는 형식은 쿼드콥터 기준, 고정익은 멈출 수 없다', () => {
    expect(profileFor('Type 99').key).toBe('quad');
    expect(profileFor('Fixed wing').canHover).toBe(false);
  });
});
