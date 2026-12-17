/** 조종기 끝값 보정: 스틱을 움직이는 동안 채널마다 가장 작은 값과 큰 값을 모으고, 쓸 설정값을 만든다 */
export interface RcSpan { min: number; max: number; now: number }

/** 이만큼은 움직여야 그 채널을 맞춘 것으로 본다 (µs) */
export const RC_MOVED = 300;
const good = (v: number): boolean => v >= 800 && v <= 2200;

export function addRc(spans: RcSpan[], rc: number[]): RcSpan[] {
  return rc.map((v, i) => {
    const s = spans[i];
    if (!good(v)) return s ?? { min: 0, max: 0, now: 0 }; // 0 = 그 채널 신호 없음
    return s && s.max ? { min: Math.min(s.min, v), max: Math.max(s.max, v), now: v } : { min: v, max: v, now: v };
  });
}

/**
 * sticks: 롤·피치·스로틀·요 채널 번호 (1부터). 마지막 순간의 값이 중립이므로 스틱을 가운데 두고(스로틀은 맨 아래) 저장해야 한다.
 * 맞지 않으면 무엇을 해야 하는지 problem 으로 알린다.
 */
export function rcParams(spans: RcSpan[], sticks: { roll: number; pitch: number; throttle: number; yaw: number }): { values: Array<[string, number]>; problem: string } {
  const label: Array<[keyof typeof sticks, string]> = [['roll', '롤'], ['pitch', '피치'], ['throttle', '스로틀'], ['yaw', '요']];
  for (const [key, text] of label) {
    const s = spans[sticks[key] - 1];
    if (!s || s.max - s.min < RC_MOVED) return { values: [], problem: `${text} 스틱을 끝까지 움직여 주세요` };
    if (key === 'throttle') {
      if (s.now - s.min > 30) return { values: [], problem: '스로틀을 맨 아래로 내려 주세요' };
    } else if (Math.abs(s.now - (s.min + s.max) / 2) > (s.max - s.min) * 0.2) return { values: [], problem: `${text} 스틱을 가운데에 놓아 주세요` };
  }
  const values: Array<[string, number]> = [];
  spans.forEach((s, i) => {
    if (s.max - s.min < RC_MOVED) return; // 움직이지 않은 스위치는 원래 값을 둔다
    const n = i + 1;
    values.push([`RC${n}_MIN`, s.min], [`RC${n}_MAX`, s.max], [`RC${n}_TRIM`, n === sticks.throttle ? s.min : s.now]);
  });
  return { values, problem: '' };
}
