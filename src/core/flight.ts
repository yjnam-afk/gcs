import type { TelemetryFrame } from './types.ts';

/**
 * 떠 있는가. 기체가 스스로 알려 주는 값(EXTENDED_SYS_STATE)을 먼저 믿고, 없을 때만 고도로 짐작한다.
 * 고도만 보면 이륙 지점보다 낮은 곳을 날 때 땅에 있는 것으로 잘못 안다.
 */
export function isFlying(f: Pick<TelemetryFrame, 'armed' | 'altRelM' | 'landed'> | null | undefined): boolean {
  if (!f || !f.armed) return false;
  return typeof f.landed === 'boolean' ? !f.landed : f.altRelM > 1;
}
