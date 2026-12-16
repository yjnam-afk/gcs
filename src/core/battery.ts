/**
 * "배터리 퍼센트보다 지금 돌아올 수 있는지가 먼저"
 * 남은 배터리를 임무 가용 / 여유 / 복귀·착륙 필요량 세 부분으로 나눈다.
 */

/** 기체에 들어 있는 배터리 기준 전압 */
export const BATTERY_PARAMS = ['BATT_LOW_VOLT', 'BATT_CRT_VOLT'];
export type BatteryLevel = 'ok' | 'low' | 'critical';
/** 급가속으로 전압이 잠깐 떨어진 것은 세지 않는다: 이만큼 이어져야 낮음으로 본다 (ArduPilot 의 BATT_LOW_TIMER 기본값과 같다) */
export const SAG_HOLD_MS = 10_000;
/** 낮음 기준의 이만큼 위까지는 이륙 전에 「얼마 안 남음」으로 알린다 */
const NEAR_LOW = 1.04;

/** 믿을 수 있는 전압인지 (못 재면 0 이나 65.5 V 가 온다) */
export const voltsOf = (v: number): number | null => (Number.isFinite(v) && v > 1 && v < 65 ? v : null);
export const voltText = (v: number): string => { const x = voltsOf(v); return x === null ? '—' : `${x.toFixed(1)} V`; };

type Tuned = Record<string, number | null> | null | undefined;
export function voltLimits(tuned: Tuned): { low: number | null; critical: number | null } {
  const ok = (v: number | null | undefined): number | null => (typeof v === 'number' && v > 1 ? v : null); // 0 = 기체에서 쓰지 않음
  return { low: ok(tuned?.BATT_LOW_VOLT), critical: ok(tuned?.BATT_CRT_VOLT) };
}

/** 지금 이 순간의 전압 등급. 기준 전압이 없거나 전압을 못 재면 null */
export function voltLevel(volts: number, tuned: Tuned): BatteryLevel | null {
  const v = voltsOf(volts);
  const { low, critical } = voltLimits(tuned);
  if (v === null || (low === null && critical === null)) return null;
  if (critical !== null && v < critical) return 'critical';
  return low !== null && v < low ? 'low' : 'ok';
}
/** 이륙 전: 낮음은 아니지만 기준에 가까움 */
export function nearLow(volts: number, tuned: Tuned): boolean {
  const v = voltsOf(volts);
  const { low } = voltLimits(tuned);
  return v !== null && low !== null && v < low * NEAR_LOW;
}

const RANK: Record<BatteryLevel, number> = { ok: 0, low: 1, critical: 2 };
export interface BatteryState { level: BatteryLevel | null; next: BatteryLevel | null; sinceMs: number }
/** 등급이 10초 이어질 때만 바꾼다. 처음 받은 값은 바로 쓴다 */
export function stepBattery(prev: BatteryState | null | undefined, now: BatteryLevel | null, nowMs: number): BatteryState {
  if (!prev || prev.level === null || now === null || now === prev.level) return { level: now, next: now, sinceMs: nowMs };
  // 지금 등급보다 나쁜 상태가 이어지는 한 시계는 계속 간다 (낮음과 위험 사이를 오가도 처음부터 다시 세지 않는다). 그때는 덜 나쁜 쪽으로 먼저 올린다
  const both = prev.next !== null && RANK[now] > RANK[prev.level] && RANK[prev.next] > RANK[prev.level];
  const next = both && RANK[prev.next!] < RANK[now] ? prev.next! : now;
  const sinceMs = both || now === prev.next ? prev.sinceMs : nowMs;
  return nowMs - sinceMs >= SAG_HOLD_MS ? { level: next, next, sinceMs: nowMs } : { level: prev.level, next, sinceMs };
}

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
  /** 복귀하고도 여유를 남기려면 있어야 하는 비행 시간 (초) */
  needS: number;
  /** 지금 배터리로 더 날 수 있는 시간 (초) */
  leftS: number;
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
    needS: requiredPct / drain,
    leftS: input.batteryPct / drain,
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
