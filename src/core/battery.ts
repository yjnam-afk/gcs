/**
 * "배터리 퍼센트보다 지금 돌아올 수 있는지가 먼저"
 * 남은 배터리를 임무 가용 / 여유 / 복귀·착륙 필요량 세 부분으로 나눈다.
 */

export interface ReturnEstimateInput {
  batteryPct: number;
  /** 홈까지 수평 거리 */
  homeDistanceM: number;
  /** 현재 상대 고도 */
  altRelM: number;
  /** 최근 소모율 (%/초). 아직 모르면 null → 기본값 사용 */
  drainPctPerS: number | null;
}

export interface ReturnEstimateConfig {
  /** 복귀 비행 속도 */
  returnSpeedMs: number;
  /** 착륙 하강 속도 */
  descentSpeedMs: number;
  /** 소모율을 모를 때 쓰는 기본값 (%/초) */
  defaultDrainPctPerS: number;
  /** 맞바람·오차 대비 배수 */
  safetyFactor: number;
  /** 착륙 후에도 남겨 둘 최소 잔량 (%) */
  landingReservePct: number;
  /** 필요량 위에 얹는 여유 (%) */
  marginPct: number;
}

export const DEFAULT_RETURN_CONFIG: ReturnEstimateConfig = {
  returnSpeedMs: 8,
  descentSpeedMs: 1.5,
  defaultDrainPctPerS: 100 / (25 * 60), // 25분 비행 기준
  safetyFactor: 1.3,
  landingReservePct: 10,
  marginPct: 8,
};

export type ReturnStatus = 'ok' | 'return-now' | 'insufficient';

export interface ReturnEstimate {
  /** 복귀·착륙에 필요한 양 (%, 착륙 후 남길 잔량 포함) */
  requiredPct: number;
  /** 여유분 (%) */
  marginPct: number;
  /** 임무에 더 쓸 수 있는 양 (%). 0 이하면 복귀해야 함 */
  usablePct: number;
  /** 복귀에 걸리는 예상 시간 (초) */
  returnTimeS: number;
  /** 임무 가용량이 바닥날 때까지 남은 시간 (초). 소모율을 모르면 null */
  timeToReturnPointS: number | null;
  status: ReturnStatus;
}

export function estimateReturn(
  input: ReturnEstimateInput,
  config: ReturnEstimateConfig = DEFAULT_RETURN_CONFIG,
): ReturnEstimate {
  const drain = input.drainPctPerS && input.drainPctPerS > 0 ? input.drainPctPerS : config.defaultDrainPctPerS;
  const returnTimeS =
    Math.max(0, input.homeDistanceM) / config.returnSpeedMs + Math.max(0, input.altRelM) / config.descentSpeedMs;
  const requiredPct = returnTimeS * drain * config.safetyFactor + config.landingReservePct;
  const afterReturn = input.batteryPct - requiredPct;
  const marginPct = Math.max(0, Math.min(config.marginPct, afterReturn));
  const usablePct = afterReturn - config.marginPct;

  let status: ReturnStatus = 'ok';
  if (afterReturn < 0) status = 'insufficient';
  else if (usablePct <= 0) status = 'return-now';

  return {
    requiredPct,
    marginPct,
    usablePct,
    returnTimeS,
    timeToReturnPointS: usablePct > 0 ? usablePct / drain : 0,
    status,
  };
}

/** 배터리 소모율(%/초)을 완만하게 추정한다. 배터리 교체 등으로 값이 올라가면 다시 시작한다. */
export class DrainEstimator {
  private lastPct: number | null = null;
  private lastTimeMs = 0;
  private rate: number | null = null;

  update(batteryPct: number, timeMs: number): number | null {
    if (this.lastPct === null || batteryPct > this.lastPct + 0.5) {
      this.lastPct = batteryPct;
      this.lastTimeMs = timeMs;
      if (this.lastPct !== null && batteryPct > this.lastPct + 0.5) this.rate = null;
      return this.rate;
    }
    const dt = (timeMs - this.lastTimeMs) / 1000;
    if (dt < 5) return this.rate; // 5초 구간마다 한 번
    const sample = (this.lastPct - batteryPct) / dt;
    // 시험 주입처럼 한 번에 크게 떨어진 값은 소모율로 보지 않는다
    if (sample >= 0 && sample < 1) {
      this.rate = this.rate === null ? sample : this.rate * 0.8 + sample * 0.2;
    }
    this.lastPct = batteryPct;
    this.lastTimeMs = timeMs;
    return this.rate;
  }
}
