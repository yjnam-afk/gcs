/**
 * 기종별 운용 값. 기체가 하트비트로 알려 주는 형식(쿼드·헥사·수직이착륙·고정익)에 따라
 * 속도, 체공 시간, 이륙 높이, 멈추는 방식이 다르므로 GCS 의 계산과 안내도 달라져야 한다.
 * 값은 대표적인 소형 기체 기준의 출발값이다. 실제 기체 제원에 맞게 고쳐 써야 한다.
 */
import type { ReturnEstimateConfig } from './battery';
import { BATTERY_PARAMS, DEFAULT_RETURN_CONFIG } from './battery';

export type ModelKind = 'quad' | 'hexa' | 'vtol' | 'plane';

export interface VehicleProfile {
  key: ModelKind;
  label: string;
  cruiseMs: number;
  returnSpeedMs: number;
  descentMs: number;
  /** 가득 찬 배터리로 나는 시간 (분) */
  enduranceMin: number;
  defaultTakeoffM: number;
  /** 제자리에 멈출 수 있는가 */
  canHover: boolean;
  /** "일시 정지"를 눌렀을 때 실제로 일어나는 일 */
  holdText: string;
  /** 운용할 때 알아야 할 점 */
  note: string;
}

const QUAD: VehicleProfile = {
  key: 'quad', label: '쿼드콥터', cruiseMs: 10, returnSpeedMs: 8, descentMs: 1.5, enduranceMin: 25,
  defaultTakeoffM: 30, canHover: true, holdText: '제자리 비행',
  note: '어디서나 수직으로 뜨고 내림. 체공 시간이 짧아 복귀 배터리를 먼저 볼 것',
};

const PROFILES: Record<string, VehicleProfile> = {
  Quadrotor: QUAD,
  Hexarotor: {
    key: 'hexa', label: '헥사콥터', cruiseMs: 7, returnSpeedMs: 6, descentMs: 1.2, enduranceMin: 38,
    defaultTakeoffM: 30, canHover: true, holdText: '제자리 비행',
    note: '무거운 짐을 싣고 느리게 남. 복귀에 시간이 더 걸림. 모터 하나가 멈춰도 버틸 수 있음',
  },
  Octorotor: {
    key: 'hexa', label: '옥토콥터', cruiseMs: 7, returnSpeedMs: 6, descentMs: 1.2, enduranceMin: 30,
    defaultTakeoffM: 30, canHover: true, holdText: '제자리 비행',
    note: '무거운 임무장비용. 소모가 커 체공 시간이 짧음',
  },
  VTOL: {
    key: 'vtol', label: '수직이착륙 고정익', cruiseMs: 18, returnSpeedMs: 16, descentMs: 2, enduranceMin: 70,
    defaultTakeoffM: 40, canHover: true, holdText: '제자리 비행 (소모 큼) 또는 선회',
    note: '수직으로 뜬 뒤 날개로 빠르게 멀리 감. 제자리 비행은 배터리를 많이 써서 오래 두면 안 됨. 전환 구간에 높이 여유 필요',
  },
  'Fixed wing': {
    key: 'plane', label: '고정익', cruiseMs: 20, returnSpeedMs: 18, descentMs: 2.5, enduranceMin: 90,
    defaultTakeoffM: 60, canHover: false, holdText: '그 자리 위를 선회 (멈출 수 없음)',
    note: '멈출 수 없고 선회 반경이 필요함. 이착륙에 활주 공간이나 발사·회수 장비가 필요함',
  },
};

export function profileFor(vehicleType: string): VehicleProfile {
  return PROFILES[vehicleType] ?? QUAD;
}

/** 기체에서 읽어 오는 속도 설정 (멀티콥터 cm/s, 고정익 m/s) */
export const SPEED_PARAMS = ['WPNAV_SPEED', 'RTL_SPEED', 'AIRSPEED_CRUISE'];
/** 접속하면 읽어 두는 값: 속도 + 배터리 기준 전압 + 복귀 높이(cm) */
export const TUNED_PARAMS = [...SPEED_PARAMS, ...BATTERY_PARAMS, 'RTL_ALT'];

/** 이 기체의 운용 값: 기종 대푯값에, 기체에 실제로 들어 있는 속도를 덮어쓴다 */
export function profileOf(entry: { info: { vehicleType: string }; tuned?: Record<string, number | null> | null }): VehicleProfile {
  const base = profileFor(entry.info.vehicleType);
  const t = entry.tuned;
  if (!t) return base;
  const ok = (v: number | null | undefined, scale: number): number | null => (typeof v === 'number' && v * scale >= 1 && v * scale <= 60 ? v * scale : null);
  const cruise = ok(t.AIRSPEED_CRUISE, 1) ?? ok(t.WPNAV_SPEED, 0.01);
  if (cruise === null) return base;
  // RTL_SPEED 가 0 이면 기체는 임무 속도로 돌아온다
  return { ...base, cruiseMs: cruise, returnSpeedMs: ok(t.RTL_SPEED, 0.01) ?? cruise };
}

/** 기종에 맞춘 복귀 배터리 계산 기준 */
export function returnConfigFor(profile: VehicleProfile): ReturnEstimateConfig {
  return {
    ...DEFAULT_RETURN_CONFIG,
    returnSpeedMs: profile.returnSpeedMs,
    descentSpeedMs: profile.descentMs,
    defaultDrainPctPerS: 100 / (profile.enduranceMin * 60),
  };
}
