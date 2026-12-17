import { describe, expect, it } from 'vitest';
import { before, columns, niceRange } from './chartLine.ts';

describe('기록 그래프', () => {
  it('한 칸에 모인 값은 최솟값·최댓값을 남기고, 빈 동안은 끊는다', () => {
    const t = [0, 10, 20, 500, 9000, 9010];
    const c = columns(t, [1, 50, 2, null, 3, 4], 0, 10_000, 100);
    expect(c).toEqual([{ x: 0, min: 1, max: 50, last: 2 }, null, { x: 90, min: 3, max: 4, last: 4 }]);
  });
  it('눈금 끝은 값을 모두 담고, 거의 변하지 않는 값은 부풀리지 않는다', () => {
    expect(niceRange(0, 43, 10)).toEqual([0, 50]);
    expect(niceRange(0, 0, 10)).toEqual([0, 10]);
    const [lo, hi] = niceRange(16.1, 16.4, 2);
    expect(lo).toBeLessThanOrEqual(16.1);
    expect(hi).toBeGreaterThanOrEqual(16.4);
    expect(hi - lo).toBeGreaterThanOrEqual(2);
  });
  it('시각으로 자리를 찾는다', () => {
    expect([before([5, 10], 4), before([5, 10], 5), before([5, 10], 99), before([], 1)]).toEqual([-1, 0, 1, -1]);
  });
});
