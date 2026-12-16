import { describe, expect, it } from 'vitest';
import { nearLow, SAG_HOLD_MS, stepBattery, voltLevel, voltText } from './battery';

const tuned = { BATT_LOW_VOLT: 14.4, BATT_CRT_VOLT: 14.0 };

describe('배터리 전압', () => {
  it('기체에 들어 있는 기준 전압과 견준다', () => {
    expect(voltLevel(15.2, tuned)).toBe('ok');
    expect(voltLevel(14.3, tuned)).toBe('low');
    expect(voltLevel(13.9, tuned)).toBe('critical');
  });
  it('기준이 없거나(0) 전압을 못 재면 판단하지 않는다', () => {
    expect(voltLevel(15, null)).toBeNull();
    expect(voltLevel(15, { BATT_LOW_VOLT: 0, BATT_CRT_VOLT: 0 })).toBeNull();
    expect(voltLevel(0, tuned)).toBeNull();
    expect(voltLevel(65.535, tuned)).toBeNull();
    expect(voltText(65.535)).toBe('—');
  });
  it('잠깐 떨어진 전압은 세지 않고, 10초 이어지면 바꾼다', () => {
    let s = stepBattery(null, 'ok', 0);
    s = stepBattery(s, 'low', 1000);
    expect(s.level).toBe('ok');
    s = stepBattery(s, 'ok', 3000);
    s = stepBattery(s, 'low', 4000);
    s = stepBattery(s, 'low', 4000 + SAG_HOLD_MS - 1);
    expect(s.level).toBe('ok');
    expect(stepBattery(s, 'low', 4000 + SAG_HOLD_MS).level).toBe('low');
  });
  it('위험이 이어지면 위험. 낮음과 위험 사이를 오가도 10초 뒤에는 낮음이 된다', () => {
    let s = stepBattery(null, 'ok', 0);
    for (let t = 1000; t <= 11_000; t += 1000) s = stepBattery(s, 'critical', t);
    expect(s.level).toBe('critical');
    s = stepBattery(null, 'ok', 0);
    for (let t = 1000; t <= 11_000; t += 1000) s = stepBattery(s, t % 2000 ? 'low' : 'critical', t);
    expect(s.level).toBe('low');
  });
  it('이륙 전: 기준에 가까우면 알린다', () => {
    expect(nearLow(14.8, tuned)).toBe(true);
    expect(nearLow(15.6, tuned)).toBe(false);
  });
});
