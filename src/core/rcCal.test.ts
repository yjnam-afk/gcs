import { describe, expect, it } from 'vitest';
import { addRc, rcParams, type RcSpan } from './rcCal.ts';

const sticks = { roll: 1, pitch: 2, throttle: 3, yaw: 4 };
const run = (...list: number[][]): RcSpan[] => list.reduce<RcSpan[]>(addRc, []);

describe('조종기 보정', () => {
  const low = [1100, 1100, 1100, 1100, 1800, 0];
  const high = [1900, 1910, 1900, 1890, 1800, 0];
  it('끝값과 중립을 만들고, 움직이지 않은 채널과 신호 없는 채널은 건드리지 않는다', () => {
    const r = rcParams(run(low, high, [1502, 1498, 1101, 1500, 1800, 0]), sticks);
    expect(r.problem).toBe('');
    expect(Object.fromEntries(r.values)).toEqual({ RC1_MIN: 1100, RC1_MAX: 1900, RC1_TRIM: 1502, RC2_MIN: 1100, RC2_MAX: 1910, RC2_TRIM: 1498, RC3_MIN: 1100, RC3_MAX: 1900, RC3_TRIM: 1100, RC4_MIN: 1100, RC4_MAX: 1890, RC4_TRIM: 1500 });
  });
  it('덜 움직였거나 스틱이 제자리가 아니면 저장하지 않는다', () => {
    expect(rcParams(run([1500, 1500, 1100, 1500]), sticks).problem).toContain('롤 스틱을 끝까지');
    expect(rcParams(run(low, high, [1500, 1500, 1500, 1500, 1800, 0]), sticks).problem).toContain('스로틀을 맨 아래');
    expect(rcParams(run(low, high, [1500, 1500, 1100, 1890, 1800, 0]), sticks).problem).toContain('요 스틱을 가운데');
    expect(rcParams([], sticks).values).toEqual([]);
  });
  it('튄 값(범위 밖)은 끝값으로 삼지 않는다', () => {
    expect(run([1500], [65535], [100])[0]).toEqual({ min: 1500, max: 1500, now: 1500 });
  });
});
