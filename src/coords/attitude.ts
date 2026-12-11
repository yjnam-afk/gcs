/**
 * 좌표·자세 변환을 한곳에 모은 파일.
 *
 * 기체 자세: NED(북-동-아래) 기준 오일러각, 단위는 전부 도(deg).
 *   - yawDeg   : 0 = 북, 시계 방향 양수 (90 = 동)
 *   - pitchDeg : 기수 들면 양수
 *   - rollDeg  : 오른쪽 날개가 내려가면 양수
 * Cesium 지역 좌표: ENU(동-북-위).
 *
 * Cesium 없이 계산하는 순수 함수만 둔다. Cesium 타입으로 바꾸는 부분은 cesium/pose.ts.
 */

export type Vec3 = readonly [number, number, number];

/** NED 오일러각, 도 단위 */
export interface AttitudeDeg {
  rollDeg: number;
  pitchDeg: number;
  yawDeg: number;
}

/** ENU 좌표로 표현한 기체 축 (모두 단위 벡터) */
export interface BodyAxesEnu {
  /** 기수 방향 */
  forward: Vec3;
  /** 오른쪽 날개 방향 */
  right: Vec3;
  /** 기체 위쪽 (기체 z축의 반대) */
  up: Vec3;
}

const DEG = Math.PI / 180;

export function degToRad(deg: number): number {
  return deg * DEG;
}

export function radToDeg(rad: number): number {
  return rad / DEG;
}

/** 각도를 [0, 360) 으로 */
export function wrap360(deg: number): number {
  const r = deg % 360;
  return r < 0 ? r + 360 : r;
}

/** 각도를 (-180, 180] 으로 */
export function wrap180(deg: number): number {
  const r = wrap360(deg);
  return r > 180 ? r - 360 : r;
}

/** 가장 짧은 방향으로 각도 보간 */
export function lerpAngleDeg(a: number, b: number, t: number): number {
  return a + wrap180(b - a) * t;
}

/**
 * NED 오일러각(Z-Y-X 순서: 요 → 피치 → 롤)을 ENU 좌표의 기체 축으로 바꾼다.
 *
 * NED에서의 기체 축을 먼저 구한 뒤 (n, e, d) → (e, n, -d) 로 ENU로 옮긴다.
 */
export function nedAttitudeToEnuAxes(att: AttitudeDeg): BodyAxesEnu {
  const r = att.rollDeg * DEG;
  const p = att.pitchDeg * DEG;
  const y = att.yawDeg * DEG;
  const cr = Math.cos(r), sr = Math.sin(r);
  const cp = Math.cos(p), sp = Math.sin(p);
  const cy = Math.cos(y), sy = Math.sin(y);

  // 회전 행렬 R = Rz(yaw) · Ry(pitch) · Rx(roll) 의 열 = NED에서 본 기체 x, y, z 축
  const xN = cy * cp, xE = sy * cp, xD = -sp; // 기수
  const yN = cy * sp * sr - sy * cr, yE = sy * sp * sr + cy * cr, yD = cp * sr; // 오른쪽
  const zN = cy * sp * cr + sy * sr, zE = sy * sp * cr - cy * sr, zD = cp * cr; // 아래

  return {
    forward: [xE, xN, -xD],
    right: [yE, yN, -yD],
    up: [-zE, -zN, zD],
  };
}

/**
 * 합성 시야(1인칭) 카메라가 쓸 방향·위 벡터.
 * 카메라는 기수 방향 고정 장착으로 보고, tiltDeg 만큼 아래(음수)로 숙일 수 있다.
 */
export function cameraAxesEnu(att: AttitudeDeg, tiltDeg = 0): { direction: Vec3; up: Vec3 } {
  const { forward, up } = nedAttitudeToEnuAxes(att);
  if (tiltDeg === 0) return { direction: forward, up };
  const t = tiltDeg * DEG;
  const c = Math.cos(t), s = Math.sin(t);
  // 기체 오른쪽 축을 중심으로 forward/up 을 회전 (tilt 양수 = 위로)
  return {
    direction: [forward[0] * c + up[0] * s, forward[1] * c + up[1] * s, forward[2] * c + up[2] * s],
    up: [up[0] * c - forward[0] * s, up[1] * c - forward[1] * s, up[2] * c - forward[2] * s],
  };
}

/**
 * Cesium HeadingPitchRoll(라디안)로 변환.
 * Cesium 카메라의 heading(북 기준 시계 방향)·pitch(수평 기준 위 양수)·roll(오른쪽 기울임 양수)은
 * NED 오일러각과 부호가 같다. 단위만 바꾼다.
 */
export function nedAttitudeToCesiumHpr(att: AttitudeDeg): { heading: number; pitch: number; roll: number } {
  return {
    heading: wrap360(att.yawDeg) * DEG,
    pitch: att.pitchDeg * DEG,
    roll: att.rollDeg * DEG,
  };
}
