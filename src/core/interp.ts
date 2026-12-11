import { lerpAngleDeg } from '../coords/attitude';
import type { VehicleEntry } from './store';

export interface Pose {
  latDeg: number;
  lonDeg: number;
  altMslM: number;
  rollDeg: number;
  pitchDeg: number;
  yawDeg: number;
}

/**
 * 20Hz 프레임 사이를 화면 주사율에 맞춰 메운다.
 * 한 프레임 간격만큼 늦게 그려서 직전·최신 프레임 사이를 보간하고, 다음 프레임이 늦으면 잠깐만 외삽한다.
 */
/** 3D 화면용 자세: 고도를 지형 자료의 높이 기준으로 옮긴 값 (altMslM 자리에 화면 높이가 들어간다) */
export function displayPose(entry: VehicleEntry, nowMs: number): Pose | null {
  const pose = interpolatePose(entry, nowMs);
  if (!pose) return null;
  return {
    latDeg: pose.latDeg, lonDeg: pose.lonDeg, altMslM: pose.altMslM + entry.datumOffsetM,
    rollDeg: pose.rollDeg, pitchDeg: pose.pitchDeg, yawDeg: pose.yawDeg,
  };
}

export function interpolatePose(entry: VehicleEntry, nowMs: number): Pose | null {
  const b = entry.frame;
  if (!b) return null;
  const a = entry.prevFrame;
  const span = entry.frameAtMs - entry.prevFrameAtMs;
  if (!a || span <= 0 || span > 1000 || entry.link === 'lost') return b;
  const t = Math.max(0, Math.min(1.5, (nowMs - span - entry.prevFrameAtMs) / span));
  const lerp = (x: number, y: number): number => x + (y - x) * t;
  return {
    latDeg: lerp(a.latDeg, b.latDeg),
    lonDeg: lerp(a.lonDeg, b.lonDeg),
    altMslM: lerp(a.altMslM, b.altMslM),
    rollDeg: lerpAngleDeg(a.rollDeg, b.rollDeg, t),
    pitchDeg: lerpAngleDeg(a.pitchDeg, b.pitchDeg, t),
    yawDeg: lerpAngleDeg(a.yawDeg, b.yawDeg, t),
  };
}
