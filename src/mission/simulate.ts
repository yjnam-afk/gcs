/**
 * 경로 미리 날려 보기: 올리기 전에 임무를 시간 순서로 풀어, 몇 분 몇 초에 어디에 있을지 계산한다.
 * 실제 비행이 아니라 기종의 순항·복귀·상승·하강 속도로 셈한 예상이다.
 */
import { distanceM } from '../core/geo';
import type { HomePosition, Mission } from '../core/types';

export interface SimSpeeds {
  cruiseMs: number;
  returnMs: number;
  climbMs: number;
  descentMs: number;
  /** 복귀 높이 (이륙 지점 기준 m). 모르면 지금 높이로 돌아온다 */
  rtlAltM?: number | null;
}

export interface SimKey { tS: number; latDeg: number; lonDeg: number; altRelM: number; item: number }
export interface FlightSim { keys: SimKey[]; totalS: number; lengthM: number }

const NAV_WAYPOINT = 16;
const PAYLOAD_PLACE = 94;
/** 짐을 놓고 머무는 시간 */
const PLACE_HOLD_S = 3;
const MAX_KEYS = 4000;

export function simulateFlight(mission: Mission, home: HomePosition, speeds: SimSpeeds): FlightSim {
  const keys: SimKey[] = [{ tS: 0, latDeg: home.latDeg, lonDeg: home.lonDeg, altRelM: 0, item: 0 }];
  let lengthM = 0;
  const cruise = Math.max(0.5, speeds.cruiseMs);
  const back = Math.max(0.5, speeds.returnMs);
  const up = Math.max(0.3, speeds.climbMs);
  const down = Math.max(0.3, speeds.descentMs);
  const move = (to: { latDeg: number; lonDeg: number; altRelM: number }, item: number, speedMs: number): void => {
    const from = keys[keys.length - 1];
    const flat = distanceM(from, to);
    const dz = to.altRelM - from.altRelM;
    const dt = Math.max(flat / speedMs, Math.abs(dz) / (dz > 0 ? up : down));
    lengthM += flat;
    if (dt > 0.01) keys.push({ tS: from.tS + dt, latDeg: to.latDeg, lonDeg: to.lonDeg, altRelM: to.altRelM, item });
  };
  const wait = (seconds: number, item: number): void => {
    const from = keys[keys.length - 1];
    if (seconds > 0) keys.push({ ...from, tS: from.tS + seconds, item });
  };
  const jumped = new Map<number, number>();
  for (let i = 0; i < mission.items.length && keys.length < MAX_KEYS; i += 1) {
    const it = mission.items[i];
    const here = keys[keys.length - 1];
    if (it.kind === 'TAKEOFF') move({ latDeg: here.latDeg, lonDeg: here.lonDeg, altRelM: it.altRelM }, i, cruise);
    else if (it.kind === 'WAYPOINT') {
      const command = it.raw?.command ?? NAV_WAYPOINT;
      move(it, i, cruise);
      if (command === NAV_WAYPOINT) wait(it.raw?.params[0] ?? 0, i);
      else if (command === PAYLOAD_PLACE) {
        const limit = it.raw?.params[0] ?? 0;
        const low = Math.max(1, limit > 0 ? it.altRelM - Math.max(0, limit - 3) : 1);
        move({ ...it, altRelM: low }, i, cruise);
        wait(PLACE_HOLD_S, i);
        move(it, i, cruise);
      }
    } else if (it.kind === 'LAND') {
      move({ latDeg: it.latDeg || here.latDeg, lonDeg: it.lonDeg || here.lonDeg, altRelM: here.altRelM }, i, cruise);
      move({ ...keys[keys.length - 1], altRelM: 0 }, i, cruise);
      break;
    } else if (it.kind === 'RTL') {
      const alt = Math.max(here.altRelM, speeds.rtlAltM ?? 0);
      move({ latDeg: here.latDeg, lonDeg: here.lonDeg, altRelM: alt }, i, back);
      move({ latDeg: home.latDeg, lonDeg: home.lonDeg, altRelM: alt }, i, back);
      move({ latDeg: home.latDeg, lonDeg: home.lonDeg, altRelM: 0 }, i, back);
      break;
    } else if (it.kind === 'JUMP' && it.jumpTo !== undefined && it.jumpTo >= 0 && it.jumpTo < i) {
      // 끝없이 도는 임무는 한 바퀴만 보여 준다
      const repeat = it.repeat === undefined || it.repeat < 0 ? 0 : it.repeat;
      const done = jumped.get(i) ?? 0;
      if (done < repeat) {
        jumped.set(i, done + 1);
        i = it.jumpTo - 1;
      } else if (it.repeat !== undefined && it.repeat < 0) break;
    }
  }
  return { keys, totalS: keys[keys.length - 1].tS, lengthM };
}

/** 그 시각의 위치 (시각이 범위를 벗어나면 처음·끝) */
export function simAt(sim: FlightSim, tS: number): SimKey {
  const keys = sim.keys;
  if (tS <= 0) return keys[0];
  if (tS >= sim.totalS) return keys[keys.length - 1];
  let lo = 0;
  let hi = keys.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (keys[mid].tS <= tS) lo = mid;
    else hi = mid;
  }
  const a = keys[lo];
  const b = keys[hi];
  const k = (tS - a.tS) / Math.max(1e-6, b.tS - a.tS);
  return { tS, latDeg: a.latDeg + (b.latDeg - a.latDeg) * k, lonDeg: a.lonDeg + (b.lonDeg - a.lonDeg) * k, altRelM: a.altRelM + (b.altRelM - a.altRelM) * k, item: b.item };
}
