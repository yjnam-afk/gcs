import { MAV } from '../mavlink/defs.ts';

/** ArduCopter 비행 모드 번호 */
export const COPTER_MODES: Record<number, string> = {
  0: 'STABILIZE', 1: 'ACRO', 2: 'ALT_HOLD', 3: 'AUTO', 4: 'GUIDED', 5: 'LOITER', 6: 'RTL', 7: 'CIRCLE',
  9: 'LAND', 11: 'DRIFT', 13: 'SPORT', 15: 'AUTOTUNE', 16: 'POSHOLD', 17: 'BRAKE', 18: 'THROW',
  20: 'GUIDED_NOGPS', 21: 'SMART_RTL',
};

/** ArduPlane 비행 모드 번호 (표시용 일부) */
const PLANE_MODES: Record<number, string> = {
  0: 'MANUAL', 1: 'CIRCLE', 2: 'STABILIZE', 5: 'FBWA', 6: 'FBWB', 7: 'CRUISE', 10: 'AUTO', 11: 'RTL',
  12: 'LOITER', 13: 'TAKEOFF', 15: 'GUIDED', 17: 'QSTABILIZE', 18: 'QHOVER', 19: 'QLOITER', 20: 'QLAND', 21: 'QRTL',
};

/** PX4 custom_mode = main(16~23비트) | sub(24~31비트). 이름은 이 GCS의 공통 이름으로 맞춘다 */
const PX4_MAIN: Record<number, string> = { 1: 'MANUAL', 2: 'ALT_HOLD', 3: 'LOITER', 5: 'ACRO', 6: 'OFFBOARD', 7: 'STABILIZE' };
const PX4_AUTO_SUB: Record<number, string> = { 2: 'TAKEOFF', 3: 'HOLD', 4: 'AUTO', 5: 'RTL', 6: 'LAND' };
const PX4_BY_NAME: Record<string, number> = {
  LOITER: (3 << 16), HOLD: (4 << 16) | (3 << 24), AUTO: (4 << 16) | (4 << 24), RTL: (4 << 16) | (5 << 24),
  LAND: (4 << 16) | (6 << 24), ALT_HOLD: (2 << 16), STABILIZE: (7 << 16), GUIDED: (4 << 16) | (3 << 24),
};

export function autopilotName(autopilot: number): string {
  if (autopilot === MAV.AUTOPILOT.ARDUPILOTMEGA) return 'ArduPilot';
  if (autopilot === MAV.AUTOPILOT.PX4) return 'PX4';
  return 'Generic';
}

export function vehicleTypeName(type: number): string {
  const names: Record<number, string> = {
    1: 'Fixed wing', 2: 'Quadrotor', 3: 'Coaxial', 4: 'Helicopter', 10: 'Rover', 11: 'Boat', 12: 'Submarine',
    13: 'Hexarotor', 14: 'Octorotor', 19: 'VTOL', 20: 'VTOL', 21: 'VTOL', 22: 'VTOL',
  };
  return names[type] ?? `Type ${type}`;
}

/**
 * 수직이착륙 고정익(쿼드플레인)은 멀티콥터처럼 쓰는 모드 이름 앞에 Q 가 붙는다.
 * 화면과 경고 규칙은 공통 이름(LOITER·LAND·RTL)으로 판단하므로 여기서 맞춰 준다.
 */
const VTOL_ALIAS: Record<string, string> = { STABILIZE: 'QSTABILIZE', LOITER: 'QLOITER', LAND: 'QLAND', RTL: 'QRTL' };
const VTOL_COMMON: Record<string, string> = { QSTABILIZE: 'STABILIZE', QLOITER: 'LOITER', QHOVER: 'LOITER', QLAND: 'LAND', QRTL: 'RTL' };

function isVtol(type: number): boolean {
  return type >= 19 && type <= 22;
}

function isPlane(type: number): boolean {
  return type === 1 || (type >= 19 && type <= 22);
}

/** 하트비트의 custom_mode 를 모드 이름으로 */
export function modeName(autopilot: number, vehicleType: number, customMode: number): string {
  if (autopilot === MAV.AUTOPILOT.PX4) {
    const main = (customMode >> 16) & 0xff;
    const sub = (customMode >> 24) & 0xff;
    if (main === 4) return PX4_AUTO_SUB[sub] ?? `AUTO.${sub}`;
    return PX4_MAIN[main] ?? `MODE ${main}`;
  }
  const table = isPlane(vehicleType) ? PLANE_MODES : COPTER_MODES;
  const name = table[customMode] ?? `MODE ${customMode}`;
  return isVtol(vehicleType) ? VTOL_COMMON[name] ?? name : name;
}

/** 모드 이름을 custom_mode 번호로. 이 기체가 모르는 모드면 null */
export function modeNumber(autopilot: number, vehicleType: number, name: string): number | null {
  if (autopilot === MAV.AUTOPILOT.PX4) return PX4_BY_NAME[name] ?? null;
  const table = isPlane(vehicleType) ? PLANE_MODES : COPTER_MODES;
  const wanted = isVtol(vehicleType) ? VTOL_ALIAS[name] ?? name : name;
  for (const [num, n] of Object.entries(table)) if (n === wanted) return Number(num);
  return null;
}
