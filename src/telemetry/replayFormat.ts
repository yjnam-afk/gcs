/**
 * 비행 기록 재생에 쓰는 줄 형식 (서버가 .tlog 를 풀어 이 모양으로 보내고, 화면이 시간에 맞춰 흘린다).
 * 한 줄에 하나: 상태 한 묶음은 배열로 짧게, 그 밖의 일은 { t, e }, 푸는 정도는 { p }.
 */
import type { GpsFix, LinkEvent, TelemetryFrame } from '../core/types';

type FrameLine = [
  t: number, sysId: number, lat: number, lon: number, altMsl: number, altRel: number, roll: number, pitch: number, yaw: number,
  speed: number, climb: number, pct: number | null, volt: number, mode: string, armed: 0 | 1, landed: 0 | 1 | null,
  fix: GpsFix, sats: number, hdop: number, rssi: number | null, loss: number, seq: number,
];
export interface ReplayEvent { t: number; e: LinkEvent }

const r = (v: number, digits: number): number => Number(v.toFixed(digits));

export function packEvent(t: number, e: LinkEvent): string {
  if (e.type !== 'frame') return JSON.stringify({ t, e });
  const f = e.frame;
  const line: FrameLine = [
    t, f.sysId, r(f.latDeg, 7), r(f.lonDeg, 7), r(f.altMslM, 2), r(f.altRelM, 2), r(f.rollDeg, 1), r(f.pitchDeg, 1), r(f.yawDeg, 1),
    r(f.groundSpeedMs, 2), r(f.climbRateMs, 2), f.batteryPct, r(f.batteryV, 2), f.mode, f.armed ? 1 : 0, f.landed === null || f.landed === undefined ? null : f.landed ? 1 : 0,
    f.gpsFix, f.gpsSats, r(f.gpsHdop, 2), f.rssiDbm, r(f.linkLossPct, 1), f.missionSeq,
  ];
  return JSON.stringify(line);
}

/** 한 줄을 되돌린다. 푸는 정도만 적힌 줄이면 숫자(0~1) */
export function unpackLine(text: string): ReplayEvent | number {
  const v = JSON.parse(text) as FrameLine | ReplayEvent | { p: number };
  if (!Array.isArray(v)) return 'p' in v ? v.p : v;
  const [t, sysId, latDeg, lonDeg, altMslM, altRelM, rollDeg, pitchDeg, yawDeg, groundSpeedMs, climbRateMs, batteryPct, batteryV, mode, armed, landed, gpsFix, gpsSats, gpsHdop, rssiDbm, linkLossPct, missionSeq] = v;
  const frame: TelemetryFrame = {
    seq: 0, timeMs: t, sysId, latDeg, lonDeg, altMslM, altRelM, rollDeg, pitchDeg, yawDeg, groundSpeedMs, climbRateMs, batteryPct, batteryV,
    mode, armed: armed === 1, landed: landed === null ? null : landed === 1, gpsFix, gpsSats, gpsHdop, rssiDbm, linkLossPct, missionSeq,
  };
  return { t, e: { type: 'frame', frame } };
}
